import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import {
  CMD,
  ispKeyChecksum,
  makeXorKey,
  readLe16,
  readLe32,
  WebSerialTransport,
  WebUsbTransport,
  xorWithKey,
} from '../dist/index.js';

const html = await readFile(new URL('../test-site/index.html', import.meta.url), 'utf8');
const main = await readFile(new URL('../test-site/main.js', import.meta.url), 'utf8');
const libraryUrl = pathToFileURL(fileURLToPath(new URL('../dist/index.js', import.meta.url))).href;
let siteInstance = 0;

class MockTransport {
  constructor({ chipId = 0x84, deviceType = 0x16, protectedCode = false, failIdentify = false } = {}) {
    this.chipId = chipId;
    this.deviceType = deviceType;
    this.failIdentify = failIdentify;
    this.requests = [];
    this.closed = false;
    this.registers = new Uint8Array(12).fill(0xff);
    if (deviceType === 0x17) this.registers[0] = protectedCode ? 0 : 0xa5;
    this.uid = Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]);
    this.data = Uint8Array.from({ length: 32 * 1024 }, (_, index) => index & 0xff);
  }

  async sendRaw(raw) {
    this.requests.push(raw.slice());
  }

  async recvRaw() {
    const request = this.requests.at(-1);
    const command = request[0];
    if (command === CMD.IDENTIFY && this.failIdentify) throw new Error('Identify failed');
    let payload = [];
    if (command === CMD.IDENTIFY) payload = [this.chipId, this.deviceType];
    if (command === CMD.READ_CONFIG) {
      payload = [0, 0, ...this.registers];
      if (request[3] & 0x08) payload.push(1, 2, 3, 4);
      if (request[3] & 0x10) payload.push(...this.uid);
    }
    if (command === CMD.WRITE_CONFIG) {
      assert.equal(readLe16(request, 1), request.length - 3);
      this.registers.set(request.slice(5, 17));
    }
    if (command === CMD.ISP_KEY) payload = [ispKeyChecksum(this.uid, this.chipId)];
    if (command === CMD.PROGRAM || command === CMD.VERIFY || command === CMD.DATA_PROGRAM) payload = [0];
    if (command === CMD.DATA_READ) {
      const address = readLe32(request, 3);
      const length = readLe16(request, 7);
      payload = [0, 0, ...this.data.slice(address, address + length)];
    }
    if (command === CMD.DATA_PROGRAM) {
      const address = readLe32(request, 3);
      this.data.set(xorWithKey(request.slice(8), makeXorKey(this.uid, this.chipId)), address);
    }
    if (command === CMD.DATA_ERASE) this.data.fill(0xff);
    return Uint8Array.from([command, 0, payload.length & 0xff, payload.length >>> 8, ...payload]);
  }

  async close() {
    this.closed = true;
  }
}

function binaryFile(name, bytes) {
  const data = Uint8Array.from(bytes);
  return { name, size: data.length, arrayBuffer: async () => data.slice().buffer };
}

async function createSite(t, transport = new MockTransport()) {
  const elements = new Map();
  const downloads = [];
  let downloadBlob;
  let confirmResult = true;
  const confirmations = [];

  class Element {
    constructor(id, tag = '') {
      this.id = id;
      this.tag = tag;
      this.disabled = false;
      this.checked = false;
      this.files = [];
      this.textContent = '';
      this.children = [];
      this.listeners = {};
      this._value = '';
    }

    get value() { return this._value; }
    set value(value) {
      this._value = value;
      if (value === '' && (this.id === 'firmware' || this.id === 'data-file')) this.files = [];
    }

    addEventListener(type, handler) { this.listeners[type] = handler; }
    appendChild(child) { this.children.push(child); }
    removeAttribute(name) { delete this[name]; }
    remove() {}
    click() {
      if (this.tag === 'a') {
        downloads.push({ name: this.download, blob: downloadBlob });
        return;
      }
      if (!this.disabled) return this.listeners.click?.();
    }
    change() { return this.listeners.change?.(); }
  }

  for (const match of html.matchAll(/id="([^"]+)"/g)) elements.set(match[1], new Element(match[1]));
  for (const id of ['erase', 'verify', 'reset']) elements.get(id).checked = true;
  elements.get('baud').value = '115200';

  const document = {
    querySelector(selector) {
      const element = elements.get(selector.slice(1));
      if (!element) throw new Error(`Missing site element ${selector}`);
      return element;
    },
    createElement(tag) { return new Element('', tag); },
    body: new Element('body'),
  };
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const requestUsb = WebUsbTransport.request;
  const requestSerial = WebSerialTransport.request;
  const createObjectURL = URL.createObjectURL;
  const revokeObjectURL = URL.revokeObjectURL;
  Object.defineProperty(globalThis, 'document', { value: document, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'window', {
    value: { confirm: message => { confirmations.push(message); return confirmResult; } },
    configurable: true,
    writable: true,
  });
  WebUsbTransport.request = async () => transport;
  WebSerialTransport.request = async () => transport;
  URL.createObjectURL = blob => { downloadBlob = blob; return 'blob:test'; };
  URL.revokeObjectURL = () => {};
  t.after(() => {
    if (previousDocument) Object.defineProperty(globalThis, 'document', previousDocument);
    else delete globalThis.document;
    if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow);
    else delete globalThis.window;
    WebUsbTransport.request = requestUsb;
    WebSerialTransport.request = requestSerial;
    URL.createObjectURL = createObjectURL;
    URL.revokeObjectURL = revokeObjectURL;
  });

  const source = main.replace("from './dist/index.js';", `from '${libraryUrl}';`);
  assert.notEqual(source, main);
  const moduleUrl = `data:text/javascript;base64,${Buffer.from(source).toString('base64')}#${siteInstance++}`;
  await import(moduleUrl);

  return {
    elements,
    transport,
    downloads,
    confirmations,
    setConfirmation(value) { confirmResult = value; },
    async selectFile(id, file) {
      const element = elements.get(id);
      element.files = [file];
      await element.change();
    },
    messages() { return elements.get('log').children.map(child => child.textContent).join('\n'); },
  };
}

function commands(transport, command) {
  return transport.requests.filter(request => request[0] === command);
}

test('site gates debug by device capability and confirms configuration changes', async t => {
  const site = await createSite(t);
  assert.equal(site.elements.get('enable-debug').disabled, true);
  await site.elements.get('connect-usb').click();
  assert.equal(site.elements.get('enable-debug').disabled, false);
  assert.match(site.elements.get('device-info').textContent, /CH584/);
  assert.match(site.elements.get('device-info').textContent, /Code protection: Unknown/);

  site.setConfirmation(false);
  await site.elements.get('enable-debug').click();
  assert.equal(commands(site.transport, CMD.WRITE_CONFIG).length, 0);
  assert.match(site.confirmations.at(-1), /boot and protection settings/);

  site.setConfirmation(true);
  await site.elements.get('enable-debug').click();
  assert.deepEqual([...site.transport.registers.slice(8)], [0xdd, 0x0f, 0xff, 0x4f]);
  assert.equal(site.elements.get('status').textContent, 'Debug configuration enabled');
  assert.match(site.elements.get('config-info').textContent, /USER_CFG/);

  await site.elements.get('reset-config').click();
  assert.deepEqual([...site.transport.registers.slice(8)], [0x4f, 0xff, 0x0f, 0xd5]);
  assert.equal(site.elements.get('status').textContent, 'Configuration defaults restored');
});

test('site hides unsupported actions and safely unprotects a protected device', async t => {
  const transport = new MockTransport({ chipId: 0x70, deviceType: 0x17, protectedCode: true });
  const site = await createSite(t, transport);
  await site.elements.get('connect-usb').click();
  assert.match(site.elements.get('device-info').textContent, /CH32V307/);
  assert.equal(site.elements.get('enable-debug').disabled, true);
  assert.equal(site.elements.get('read-data').disabled, true);
  assert.equal(site.elements.get('unprotect-device').disabled, false);

  await site.elements.get('unprotect-device').click();
  assert.equal(commands(transport, CMD.WRITE_CONFIG).length, 1);
  assert.equal(commands(transport, CMD.ISP_END).length, 1);
  assert.equal(transport.closed, true);
  assert.match(site.elements.get('status').textContent, /Reconnect/);
  assert.equal(site.elements.get('unprotect-device').disabled, true);
});

test('site bounds EEPROM operations, confirms writes and downloads actual bytes', async t => {
  const site = await createSite(t);
  await site.elements.get('connect-usb').click();
  site.elements.get('data-length').value = '8';
  await site.elements.get('read-data').click();
  assert.equal(site.downloads[0].name, 'CH584-data.bin');
  assert.deepEqual([...new Uint8Array(await site.downloads[0].blob.arrayBuffer())], [0, 1, 2, 3, 4, 5, 6, 7]);

  const reads = commands(site.transport, CMD.DATA_READ).length;
  site.elements.get('data-length').value = '32769';
  await site.elements.get('read-data').click();
  assert.equal(commands(site.transport, CMD.DATA_READ).length, reads);
  assert.match(site.messages(), /Data read length must be between 1 and 32768/);

  await site.selectFile('data-file', binaryFile('large.bin', new Uint8Array(32769)));
  await site.elements.get('write-data').click();
  assert.equal(commands(site.transport, CMD.DATA_PROGRAM).length, 0);
  assert.match(site.messages(), /Data file must contain between 1 and 32768/);

  await site.selectFile('data-file', binaryFile('data.bin', [9, 8, 7]));
  site.setConfirmation(false);
  await site.elements.get('write-data').click();
  assert.equal(commands(site.transport, CMD.DATA_PROGRAM).length, 0);
  site.setConfirmation(true);
  await site.elements.get('write-data').click();
  assert.deepEqual([...site.transport.data.slice(0, 3)], [9, 8, 7]);
  assert.match(site.confirmations.at(-1), /not erased first/);
  await site.elements.get('erase-data').click();
  assert.deepEqual([...site.transport.data.slice(0, 3)], [0xff, 0xff, 0xff]);
});

test('site verifies without programming, rejects oversized firmware, and closes after reset', async t => {
  const site = await createSite(t);
  await site.elements.get('connect-usb').click();
  await site.selectFile('firmware', binaryFile('firmware.bin', [1, 2, 3]));
  await site.elements.get('verify-firmware').click();
  assert.ok(commands(site.transport, CMD.VERIFY).length > 0);
  assert.equal(commands(site.transport, CMD.PROGRAM).length, 0);
  assert.equal(site.elements.get('status').textContent, 'Firmware verified');

  await site.selectFile('firmware', binaryFile('large.bin', new Uint8Array(448 * 1024 + 1)));
  const count = site.transport.requests.length;
  await site.elements.get('flash').click();
  assert.equal(site.transport.requests.length, count);
  assert.match(site.messages(), /exceeding the advertised code flash size/);

  await site.selectFile('firmware', binaryFile('firmware.bin', [1, 2, 3]));
  site.setConfirmation(false);
  await site.elements.get('flash').click();
  assert.equal(commands(site.transport, CMD.PROGRAM).length, 0);
  site.setConfirmation(true);
  await site.elements.get('flash').click();
  assert.ok(commands(site.transport, CMD.PROGRAM).length > 0);
  assert.equal(site.transport.closed, true);
  assert.match(site.elements.get('status').textContent, /Flash complete; device reset/);
  assert.equal(site.elements.get('flash').disabled, true);
});

test('site closes the transport when identification fails', async t => {
  const transport = new MockTransport({ failIdentify: true });
  const site = await createSite(t, transport);
  await site.elements.get('connect-usb').click();
  assert.equal(transport.closed, true);
  assert.equal(site.elements.get('disconnect').disabled, true);
  assert.match(site.messages(), /Identify failed/);
});

test('site confirms code erase and reset before issuing commands', async t => {
  const site = await createSite(t);
  await site.elements.get('connect-usb').click();
  site.setConfirmation(false);
  await site.elements.get('erase-code').click();
  await site.elements.get('reset-device').click();
  assert.equal(commands(site.transport, CMD.ERASE).length, 0);
  assert.equal(commands(site.transport, CMD.ISP_END).length, 0);

  site.setConfirmation(true);
  await site.elements.get('erase-code').click();
  assert.equal(readLe32(commands(site.transport, CMD.ERASE)[0], 3), 448);
  assert.match(site.confirmations.at(-1), /entire.*code flash/);
  await site.elements.get('reset-device').click();
  assert.equal(commands(site.transport, CMD.ISP_END).length, 1);
  assert.equal(site.transport.closed, true);
  assert.equal(site.elements.get('read-config').disabled, true);
});

test('site prevents overlapping device operations', async t => {
  const transport = new MockTransport();
  const recvRaw = transport.recvRaw.bind(transport);
  let release;
  const pendingResponse = new Promise(resolve => { release = resolve; });
  transport.recvRaw = async () => {
    await pendingResponse;
    return recvRaw();
  };
  const site = await createSite(t, transport);
  const connecting = site.elements.get('connect-usb').click();
  assert.equal(site.elements.get('connect-serial').disabled, true);
  await site.elements.get('connect-serial').listeners.click();
  release();
  await connecting;
  assert.equal(commands(transport, CMD.IDENTIFY).length, 1);
  assert.equal(site.elements.get('disconnect').disabled, false);
});
