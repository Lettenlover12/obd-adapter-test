// Bluetooth LE link to an ELM327-style adapter (here: Carly Universal CUA-V200).
// Commands end with "\r"; every reply ends with the ">" prompt.

const short = (n) => `0000${n}-0000-1000-8000-00805f9b34fb`;

// Web Bluetooth only opens services listed up front. Full 128-bit strings:
// some iOS Bluetooth browsers reject numeric or named UUIDs.
const SERVICES = [
  ...['fff0', 'ffe0', '18f0', 'ffb0', 'fee7', 'ae30', 'beef', '180a', '180f'].map(short),
  'e7810a71-73ae-499d-8c15-faa9aef0c3f2',
  '49535343-fe7d-4ae5-8fa9-9fafd205e455',
  '6e400001-b5a3-f393-e0a9-e50e24dcca9e',
];

// TI firmware-update (OAD) service: writing OBD commands there could damage
// the adapter, so it is never used as the data channel.
const OAD_PREFIX = 'f000ffc0';

export class Adapter extends EventTarget {
  constructor() {
    super();
    this.device = null;
    this.tx = null;
    this.rx = null;
    this.buffer = '';
    this.waiter = null;
    this.lock = Promise.resolve();
  }

  get connected() { return !!(this.tx && this.rx); }
  get name() { return this.device?.name || 'Adapter'; }

  log(msg) { this.dispatchEvent(new CustomEvent('log', { detail: msg })); }

  async connect() {
    if (!navigator.bluetooth) {
      throw new Error('Dieser Browser kann kein Bluetooth. Auf dem iPhone die App „Bluefy“ verwenden.');
    }
    this.device = await navigator.bluetooth.requestDevice({ acceptAllDevices: true, optionalServices: SERVICES });
    this.device.addEventListener('gattserverdisconnected', () => {
      this.tx = this.rx = null;
      this.log('Verbindung getrennt.');
      this.dispatchEvent(new Event('change'));
    });
    const server = await this.device.gatt.connect();
    const services = await server.getPrimaryServices();

    let best = null;
    for (const s of services) {
      const id = s.uuid.toLowerCase();
      if (id.startsWith(OAD_PREFIX)) continue;
      let chars;
      try { chars = await s.getCharacteristics(); } catch { continue; }
      const rx = chars.find((c) => c.properties.notify || c.properties.indicate);
      const tx = chars.find((c) => c.properties.write || c.properties.writeWithoutResponse);
      // Prefer the classic FFE0 serial service when several qualify.
      if (rx && tx && (!best || id === short('ffe0'))) best = { rx, tx };
    }
    if (!best) {
      this.device.gatt.disconnect();
      throw new Error('Am Adapter wurde kein Datenkanal gefunden.');
    }
    ({ rx: this.rx, tx: this.tx } = best);
    await this.rx.startNotifications();
    this.rx.addEventListener('characteristicvaluechanged', (e) => this.onData(e));
    this.log(`Verbunden mit ${this.name} über ${this.tx.uuid}`);
    this.dispatchEvent(new Event('change'));
  }

  disconnect() { this.device?.gatt?.disconnect(); }

  onData(ev) {
    const v = ev.target.value;
    this.buffer += new TextDecoder().decode(new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
    const at = this.buffer.indexOf('>');
    if (at >= 0 && this.waiter) {
      const reply = this.buffer.slice(0, at);
      this.buffer = this.buffer.slice(at + 1);
      this.waiter(reply);
    }
  }

  // One command, one reply as trimmed lines (null on timeout or write error).
  sendRaw(cmd, timeout) {
    return new Promise(async (resolve) => {
      this.buffer = '';
      const timer = setTimeout(() => {
        this.waiter = null;
        this.log(`<- (keine Antwort) ${JSON.stringify(this.buffer)}`);
        resolve(null);
      }, timeout);
      this.waiter = (reply) => {
        clearTimeout(timer);
        this.waiter = null;
        const lines = reply.replace(/\r/g, '\n').split('\n').map((l) => l.trim()).filter(Boolean);
        this.log(`<- ${lines.join(' | ') || '(leer)'}`);
        resolve(lines);
      };
      this.log(`-> ${cmd}`);
      try {
        const data = new TextEncoder().encode(cmd + '\r');
        if (this.tx.properties.writeWithoutResponse) await this.tx.writeValueWithoutResponse(data);
        else await this.tx.writeValueWithResponse(data);
      } catch (e) {
        clearTimeout(timer);
        this.waiter = null;
        this.log(`Senden fehlgeschlagen: ${e.message}`);
        resolve(null);
      }
    });
  }

  // Exclusive access for a whole sequence, so live polling, scans and
  // battery tests never interleave their commands on the one adapter.
  run(fn) {
    const job = this.lock.then(() => {
      if (!this.connected) throw new Error('Nicht verbunden.');
      return fn((cmd, timeout = 6000) => this.sendRaw(cmd, timeout));
    });
    this.lock = job.catch(() => {});
    return job;
  }
}
