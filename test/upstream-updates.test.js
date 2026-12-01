import assert from 'node:assert/strict';
import test from 'node:test';
import { ChipDatabase, CMD, WebUsbTransport, WchIspFlasher } from '../dist/index.js';

class MockTransport {
  constructor(payloads) {
    this.payloads = payloads;
    this.requests = [];
  }

  async sendRaw(raw) {
    this.requests.push(raw);
  }

  async recvRaw() {
    const payload = this.payloads.shift();
    assert.ok(payload, 'unexpected transfer');
    const command = this.requests.at(-1)[0];
    return Uint8Array.from([command, 0, payload.length, 0, ...payload]);
  }
}

function connectedFlasher(transport, chip) {
  const flasher = new WchIspFlasher(transport);
  flasher.info = {
    chipId: chip?.chipId ?? 0x70,
    deviceType: chip?.deviceType ?? 0x17,
    chip,
    uid: new Uint8Array(8),
  };
  return flasher;
}

function configPayload(userConfig) {
  return [0, 0, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, ...userConfig];
}

test('chip lookup falls back to variants only after searching matching families', () => {
  const families = [
    { name: 'first', mcuType: 1, deviceType: 0x10, variants: [
      { name: 'fallback', chipId: 0x70, deviceType: 0x15, flashSize: 1024 },
    ] },
    { name: 'second', mcuType: 2, deviceType: 0x15, variants: [
      { name: 'family', chipId: 0x70, deviceType: 0x15, flashSize: 2048 },
    ] },
  ];
  assert.equal(new ChipDatabase(families).find(0x70, 0x115).name, 'family');
  assert.equal(new ChipDatabase(families.slice(0, 1)).find(0x70, 0x15).name, 'fallback');
  assert.equal(new ChipDatabase(families).find(0x71, 0x15), undefined);

  const alternatives = ChipDatabase.fromJson([{ name: 'f', mcuType: 0, deviceType: 0x12, variants: [
    { name: 'alternate', chipId: 1, altChipIds: [2], flashSize: 1024 },
    { name: 'wildcard', chipId: 3, altChipIds: '*', flashSize: 1024 },
  ] }]);
  assert.equal(alternatives.find(2, 0x12).name, 'alternate');
  assert.equal(alternatives.find(4, 0x12).name, 'wildcard');
  assert.equal(alternatives.find(2, 0), undefined);
});

test('upstream and legacy device types identify the intended chips', () => {
  const db = new ChipDatabase();
  for (const [id, type, name] of [
    [0x70, 0x17, 'CH32V307'],
    [0x70, 0x15, 'CH32V305'],
    [0x70, 0x28, 'CH32H417QEU6'],
    [0x82, 0x16, 'CH582'],
    [0x84, 0x16, 'CH584'],
    [0x92, 0x22, 'CH592'],
    [0x82, 0x18, 'CH582'],
    [0x92, 0x18, 'CH592'],
    [0x73, 0x18, 'CH573'],
  ]) {
    assert.equal(db.find(id, type)?.name, name);
  }
  const h417 = db.find(0x70, 0x28);
  assert.equal(h417.flashSize, 960 * 1024);
  assert.deepEqual(h417.configRegisters.map(reg => reg.name), ['RDPR_USER', 'DATA', 'WRP01', 'WRP23']);
});

test('program checks every chunk and sends a final empty program command', async () => {
  const transport = new MockTransport([[0], [0], [0]]);
  await connectedFlasher(transport).writeCode(new Uint8Array(57));
  assert.deepEqual(transport.requests.map(req => req[0]), [CMD.PROGRAM, CMD.PROGRAM, CMD.PROGRAM]);
  assert.equal(transport.requests[2].length, 8);
});

test('program rejects nonzero and missing statuses, including finalization', async () => {
  const rejected = new MockTransport([[0], [0x23]]);
  await assert.rejects(connectedFlasher(rejected).writeCode(new Uint8Array(57)), /program 0x38 rejected.*0x23/);
  assert.equal(rejected.requests.length, 2);

  const missing = new MockTransport([[]]);
  await assert.rejects(connectedFlasher(missing).writeCode(new Uint8Array(1)), /program 0x0 returned no status/);

  const final = new MockTransport([[0], [0x45]]);
  await assert.rejects(connectedFlasher(final).writeCode(new Uint8Array(1)), /program 0x1 rejected.*0x45/);

  const dataFinal = new MockTransport([[0], [0], [0x46]]);
  await assert.rejects(connectedFlasher(dataFinal).writeData(new Uint8Array(1)), /program 0x1 rejected.*0x46/);
});

test('standalone firmware verification starts the ISP key and does not program', async () => {
  const transport = new MockTransport([[0x70], [0]]);
  const flasher = connectedFlasher(transport);
  await flasher.verifyFirmware(new Uint8Array([1, 2]), { pad: false });
  assert.deepEqual(transport.requests.map(req => req[0]), [CMD.ISP_KEY, CMD.VERIFY]);
  assert.equal(transport.requests[1].length, 10);

  const invalid = new MockTransport([]);
  await assert.rejects(connectedFlasher(invalid).verifyFirmware({
    data: new Uint8Array([1]), baseAddress: 0x1000, format: 'bin', segments: [],
  }), /starting at address 0/);
  assert.equal(invalid.requests.length, 0);

  const empty = new MockTransport([]);
  await assert.rejects(connectedFlasher(empty).verifyFirmware(new Uint8Array()), /Firmware image is empty/);
  assert.equal(empty.requests.length, 0);

  const emptyFlash = new MockTransport([]);
  await assert.rejects(connectedFlasher(emptyFlash).flash(new Uint8Array()), /Firmware image is empty/);
  assert.equal(emptyFlash.requests.length, 0);

  const mismatch = new MockTransport([[0x70], [1]]);
  await assert.rejects(connectedFlasher(mismatch).verifyFirmware(new Uint8Array([1]), { pad: false }), /Verify failed/);
});

test('enableDebug writes upstream defaults and verifies the debug value', async () => {
  const chip = new ChipDatabase().find(0x84, 0x16);
  const readBack = configPayload([0xdd, 0x0f, 0xff, 0x4f]);
  const transport = new MockTransport([configPayload([0, 0, 0, 0]), [], readBack]);
  await connectedFlasher(transport, chip).enableDebug();
  assert.deepEqual(transport.requests.map(req => req[0]), [CMD.READ_CONFIG, CMD.WRITE_CONFIG, CMD.READ_CONFIG]);
  assert.equal(transport.requests[1][1] | (transport.requests[1][2] << 8), transport.requests[1].length - 3);
  assert.deepEqual([...transport.requests[1].slice(5)], readBack.slice(2));
});

test('resetConfig uses the CH59x reset value', async () => {
  const chip = new ChipDatabase().find(0x92, 0x22);
  const transport = new MockTransport([configPayload([0, 0, 0, 0]), []]);
  await connectedFlasher(transport, chip).resetConfig();
  assert.deepEqual([...transport.requests[1].slice(13)], [0x4d, 0x0f, 0xff, 0x4f]);
});

test('debug configuration rejects unsupported, incomplete, and unverified writes', async () => {
  const db = new ChipDatabase();
  const unsupported = new MockTransport([]);
  await assert.rejects(connectedFlasher(unsupported, db.find(0x70, 0x17)).enableDebug(), /does not advertise/);
  assert.equal(unsupported.requests.length, 0);

  const legacy = new MockTransport([]);
  await assert.rejects(connectedFlasher(legacy, db.find(0x82, 0x18)).enableDebug(), /does not advertise/);
  assert.equal(legacy.requests.length, 0);

  const chip = db.find(0x92, 0x22);
  const short = new MockTransport([[0, 0, 1, 2, 3]]);
  await assert.rejects(connectedFlasher(short, chip).enableDebug(), /too short for register/);
  assert.deepEqual(short.requests.map(req => req[0]), [CMD.READ_CONFIG]);

  const unverified = new MockTransport([configPayload([0, 0, 0, 0]), [], configPayload([0, 0, 0, 0])]);
  await assert.rejects(connectedFlasher(unverified, chip).enableDebug(), /Failed to verify debug configuration/);
});

test('USB configuration failure retains the underlying error', async () => {
  const original = new Error('device unavailable');
  const device = {
    opened: true,
    configuration: undefined,
    async selectConfiguration() { throw original; },
  };
  await assert.rejects(WebUsbTransport.openDevice(device), error => {
    assert.match(error.message, /Failed to select USB configuration 1/);
    assert.match(error.message, /device unavailable/);
    assert.equal(error.cause, original);
    return true;
  });
});
