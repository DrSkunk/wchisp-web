import {
  explainConfig,
  readFirmwareFile,
  SECTOR_SIZE,
  WchIspFlasher,
  WebUsbTransport,
  WebSerialTransport,
} from './dist/index.js';

const statusEl = document.querySelector('#status');
const logEl = document.querySelector('#log');
const deviceInfoEl = document.querySelector('#device-info');
const configInfoEl = document.querySelector('#config-info');
const debugHintEl = document.querySelector('#debug-hint');
const dataHintEl = document.querySelector('#data-hint');
const firmwareEl = document.querySelector('#firmware');
const baudEl = document.querySelector('#baud');
const dataLengthEl = document.querySelector('#data-length');
const dataFileEl = document.querySelector('#data-file');

const connectUsbBtn = document.querySelector('#connect-usb');
const connectSerialBtn = document.querySelector('#connect-serial');
const disconnectBtn = document.querySelector('#disconnect');
const readConfigBtn = document.querySelector('#read-config');
const resetConfigBtn = document.querySelector('#reset-config');
const enableDebugBtn = document.querySelector('#enable-debug');
const unprotectBtn = document.querySelector('#unprotect-device');
const resetDeviceBtn = document.querySelector('#reset-device');
const flashBtn = document.querySelector('#flash');
const verifyFirmwareBtn = document.querySelector('#verify-firmware');
const eraseCodeBtn = document.querySelector('#erase-code');
const readDataBtn = document.querySelector('#read-data');
const writeDataBtn = document.querySelector('#write-data');
const eraseDataBtn = document.querySelector('#erase-data');

const eraseEl = document.querySelector('#erase');
const verifyEl = document.querySelector('#verify');
const resetEl = document.querySelector('#reset');
const unprotectEl = document.querySelector('#unprotect');

/** @type {WchIspFlasher | null} */
let flasher = null;
let busy = false;
let lastProgress = { phase: '', bucket: -1 };

function setStatus(message) {
  statusEl.textContent = message;
}

function appendLog(line, isError = false) {
  const row = document.createElement('div');
  row.textContent = `[${new Date().toLocaleTimeString()}] ${line}`;
  if (isError) row.className = 'error';
  logEl.appendChild(row);
  logEl.scrollTop = logEl.scrollHeight;
}

function progressLogger(event) {
  const total = event.total || 0;
  const done = event.done || 0;
  const bucket = total > 0 ? Math.floor((done / total) * 10) : 0;
  if (event.phase === lastProgress.phase && done !== 0 && done < total && bucket <= lastProgress.bucket) return;
  lastProgress = { phase: event.phase, bucket };
  const pct = total > 0 ? ((done / total) * 100).toFixed(1) : '0.0';
  const where = typeof event.address === 'number' ? ` @0x${event.address.toString(16)}` : '';
  appendLog(`${event.phase} ${done}/${total} (${pct}%)${where}${event.message ? ` ${event.message}` : ''}`);
}

function dataFlashSize(chip) {
  const size = chip?.eepromSize;
  return Number.isSafeInteger(size) && size > 0 ? size : 0;
}

function hasReadProtection(chip) {
  return chip?.configRegisters?.some(reg => reg.fields?.some(field => field.name === 'RDPR')) ?? false;
}

function formatBytes(bytes) {
  return `${bytes.toLocaleString()} bytes`;
}

function hexBytes(bytes) {
  return bytes.length ? Array.from(bytes, value => value.toString(16).padStart(2, '0')).join(' ') : 'Not available';
}

function refreshControls() {
  const info = flasher?.info;
  const chip = info?.chip;
  const registers = chip?.configRegisters ?? [];
  const connected = Boolean(info);
  const hasDebug = registers.some(reg => reg.enableDebug !== undefined);
  const hasReset = registers.some(reg => reg.reset !== undefined);
  const canCheckProtection = hasReadProtection(chip) && info?.configRaw.length >= 3;
  const size = dataFlashSize(chip);
  const canEraseData = size > 0 && Math.ceil(size / SECTOR_SIZE) <= 0xff;
  const hasCodeFlash = Number.isSafeInteger(chip?.flashSize) && chip.flashSize > 0;

  connectUsbBtn.disabled = busy || connected;
  connectSerialBtn.disabled = busy || connected;
  baudEl.disabled = busy || connected;
  disconnectBtn.disabled = busy || !connected;
  firmwareEl.disabled = busy;
  eraseEl.disabled = busy;
  verifyEl.disabled = busy;
  resetEl.disabled = busy;
  unprotectEl.disabled = busy || !canCheckProtection;
  if (!canCheckProtection) unprotectEl.checked = false;
  flashBtn.disabled = busy || !connected || !firmwareEl.files?.length;
  verifyFirmwareBtn.disabled = busy || !connected || !firmwareEl.files?.length;
  eraseCodeBtn.disabled = busy || !connected || !hasCodeFlash;
  readConfigBtn.disabled = busy || !connected;
  resetConfigBtn.disabled = busy || !connected || !hasReset;
  enableDebugBtn.disabled = busy || !connected || !hasDebug;
  unprotectBtn.disabled = busy || !canCheckProtection || !info.codeFlashProtected;
  resetDeviceBtn.disabled = busy || !connected;
  dataLengthEl.disabled = busy || !size;
  dataFileEl.disabled = busy || !size;
  readDataBtn.disabled = busy || !size;
  writeDataBtn.disabled = busy || !size || !dataFileEl.files?.length;
  eraseDataBtn.disabled = busy || !canEraseData;

  debugHintEl.textContent = !connected
    ? 'Connect a supported device to enable debugging.'
    : hasDebug
      ? 'Enable Debug restores configuration defaults and may change boot and protection settings.'
      : 'Debug configuration is not available for this device.';
  dataHintEl.textContent = !connected
    ? 'Connect a device with advertised EEPROM/data flash support.'
    : size
      ? `Advertised data flash: ${formatBytes(size)}.${canEraseData ? '' : ' Erase is unavailable for this size.'}`
      : 'This device does not advertise EEPROM/data flash support.';
}

function renderDevice() {
  const info = flasher?.info;
  if (!info) {
    deviceInfoEl.textContent = 'No device connected.';
    configInfoEl.textContent = 'No configuration read.';
    return;
  }
  const chip = info.chip;
  const protection = hasReadProtection(chip) && info.configRaw.length >= 3
    ? info.codeFlashProtected ? 'Protected' : 'Unprotected'
    : 'Unknown';
  deviceInfoEl.textContent = [
    `Chip: ${info.name}`,
    `Chip ID: 0x${info.chipId.toString(16).padStart(2, '0')}`,
    `Device type: 0x${info.deviceType.toString(16).padStart(2, '0')}`,
    `Code flash: ${chip?.flashSize ? formatBytes(chip.flashSize) : 'Unknown'}`,
    `Data flash: ${dataFlashSize(chip) ? formatBytes(dataFlashSize(chip)) : 'Not advertised'}`,
    `Code protection: ${protection}`,
    `Bootloader: ${hexBytes(info.bootloader)}`,
    `UID: ${hexBytes(info.uid)}`,
  ].join('\n');

  const lines = [`Raw: ${hexBytes(info.configRaw)}`];
  if (!info.config.length) lines.push('No register definitions available for these bytes.');
  for (const register of info.config) {
    lines.push(`${register.name} @0x${register.offset.toString(16)}: 0x${register.value.toString(16).padStart(8, '0')}${register.explanation ? ` (${register.explanation})` : ''}`);
    for (const field of register.fields) {
      lines.push(`  ${field.name} [${field.range.join(':')}]: ${field.value}${field.explanation ? ` (${field.explanation})` : ''}`);
    }
  }
  configInfoEl.textContent = lines.join('\n');
}

function requireFlasher() {
  if (!flasher?.info) throw new Error('Connect a device first');
  return flasher;
}

function confirmAction(message) {
  if (window.confirm(message)) return true;
  appendLog('Action canceled.');
  return false;
}

async function connect(type) {
  setStatus(`Connecting via ${type}...`);
  appendLog(`Requesting ${type} device`);
  let transport;
  if (type === 'WebUSB') {
    transport = await WebUsbTransport.request();
  } else {
    const baudRate = Number(baudEl.value);
    if (!Number.isSafeInteger(baudRate) || baudRate < 9600) throw new Error('Enter a valid serial baud rate of at least 9600');
    transport = await WebSerialTransport.request({ baudRate });
  }

  const candidate = new WchIspFlasher(transport);
  let info;
  try {
    info = await candidate.connect(progressLogger);
  } catch (error) {
    try {
      await candidate.close();
    } catch (closeError) {
      appendLog(`Failed to release device after connection error: ${String(closeError)}`, true);
    }
    throw error;
  }

  flasher = candidate;
  const size = dataFlashSize(info.chip);
  dataLengthEl.value = size ? String(size) : '';
  if (size) dataLengthEl.max = String(size);
  else dataLengthEl.removeAttribute('max');
  renderDevice();
  setStatus(`Connected: ${info.name}`);
  appendLog(`Connected chip: ${info.name} (chipId=0x${info.chipId.toString(16)}, deviceType=0x${info.deviceType.toString(16)})`);
}

async function closeConnection() {
  const current = flasher;
  flasher = null;
  dataLengthEl.value = '';
  dataLengthEl.removeAttribute('max');
  dataFileEl.value = '';
  renderDevice();
  if (current) await current.close();
}

async function disconnect() {
  await closeConnection();
  setStatus('Disconnected');
  appendLog('Disconnected');
}

async function readCurrentConfig() {
  const active = requireFlasher();
  const raw = await active.readConfig(undefined, progressLogger);
  if (raw.length < 2) throw new Error('Configuration response is too short');
  const info = active.info;
  info.configRaw = raw;
  info.config = explainConfig(raw.slice(2), info.chip?.configRegisters);
  if (raw.length >= 3) info.codeFlashProtected = raw[2] !== 0xa5;
  renderDevice();
  appendLog(`Config bytes (${raw.length}): ${hexBytes(raw)}`);
}

async function readConfig() {
  setStatus('Reading config...');
  await readCurrentConfig();
  setStatus('Configuration read');
}

async function loadFirmware(info) {
  const file = firmwareEl.files?.[0];
  if (!file) throw new Error('Choose a firmware file first');
  const image = await readFirmwareFile(file);
  if (!image.data.length) throw new Error('Firmware image is empty');
  if (image.baseAddress !== 0) throw new Error(`Only images starting at address 0 are supported; got 0x${image.baseAddress.toString(16)}`);
  const paddedSize = Math.ceil(image.data.length / SECTOR_SIZE) * SECTOR_SIZE;
  if (info.chip?.flashSize && paddedSize > info.chip.flashSize) {
    throw new Error(`Firmware requires ${formatBytes(paddedSize)}, exceeding the advertised code flash size of ${formatBytes(info.chip.flashSize)}`);
  }
  return { file, image, paddedSize };
}

async function flash() {
  const active = requireFlasher();
  const info = active.info;
  const { file, image, paddedSize } = await loadFirmware(info);
  const options = {
    erase: eraseEl.checked,
    verify: verifyEl.checked,
    reset: resetEl.checked,
    unprotect: unprotectEl.checked,
    progress: progressLogger,
  };
  const warning = options.erase ? 'The required code flash sectors will be erased.' : 'Code flash will be written without an erase.';
  const unknown = info.chip?.flashSize ? '' : '\nThe device capacity is unknown; ensure the image fits.';
  const unprotect = options.unprotect && info.codeFlashProtected ? '\nUnprotect may reset the device and require reconnection.' : '';
  if (!confirmAction(`Flash ${file.name} (${formatBytes(paddedSize)} after padding) to ${info.name}?\n${warning}${unknown}${unprotect}`)) return;

  setStatus(`Flashing ${file.name}...`);
  appendLog(`Flashing ${file.name} (${formatBytes(paddedSize)} after padding)`);
  await active.flash(image, options);
  appendLog(`Flash completed for ${info.name}`);
  if (options.reset) {
    await closeConnection();
    setStatus('Flash complete; device reset. Reconnect to continue.');
  } else {
    setStatus(`Flash complete: ${info.name}`);
  }
}

async function verifyFirmware() {
  const active = requireFlasher();
  const { file, image } = await loadFirmware(active.info);
  setStatus(`Verifying ${file.name}...`);
  await active.verifyFirmware(image, { progress: progressLogger });
  appendLog(`Firmware verified: ${file.name}`);
  setStatus('Firmware verified');
}

async function eraseCode() {
  const active = requireFlasher();
  const info = active.info;
  const size = info.chip?.flashSize;
  if (!Number.isSafeInteger(size) || size <= 0) throw new Error('Code flash size is unknown');
  if (!confirmAction(`Erase the entire ${formatBytes(size)} code flash on ${info.name}? This removes its firmware.`)) return;
  setStatus('Erasing code flash...');
  const sectors = await active.eraseCode(size, 'bytes', progressLogger);
  appendLog(`Erased ${sectors} code flash sectors`);
  setStatus('Code flash erased');
}

async function resetConfig() {
  const active = requireFlasher();
  if (!confirmAction('Restore the device configuration defaults? This can change boot and protection settings and may erase firmware. Back up the device first.')) return;
  setStatus('Resetting configuration...');
  await active.resetConfig();
  appendLog('Configuration defaults written. Refreshing configuration...');
  await readCurrentConfig();
  setStatus('Configuration defaults restored');
}

async function enableDebug() {
  const active = requireFlasher();
  if (!confirmAction('Enable debugging? This restores configuration defaults and can change boot and protection settings or erase firmware. Back up the device first.')) return;
  setStatus('Enabling debug...');
  await active.enableDebug();
  appendLog('Debug configuration written and verified. Refreshing configuration...');
  await readCurrentConfig();
  setStatus('Debug configuration enabled');
}

async function unprotectDevice() {
  const active = requireFlasher();
  if (!hasReadProtection(active.info.chip) || active.info.configRaw.length < 3 || !active.info.codeFlashProtected) {
    throw new Error('The device does not report supported code flash protection');
  }
  if (!confirmAction('Remove code flash protection? This can erase firmware and will reset the device. Back up the device first.')) return;
  setStatus('Removing code flash protection...');
  await active.unprotect(false, progressLogger);
  await closeConnection();
  appendLog('Protection removed; reconnect the device in ISP mode.');
  setStatus('Device reset after unprotect. Reconnect to continue.');
}

async function resetDevice() {
  const active = requireFlasher();
  if (!confirmAction('Reset the device and exit ISP mode?')) return;
  setStatus('Resetting device...');
  await active.reset(1, progressLogger);
  await closeConnection();
  appendLog('Device reset; reconnect it in ISP mode to continue.');
  setStatus('Device reset. Reconnect to continue.');
}

async function readData() {
  const active = requireFlasher();
  const size = dataFlashSize(active.info.chip);
  const length = Number(dataLengthEl.value);
  if (!size || !Number.isSafeInteger(length) || length < 1 || length > size) {
    throw new Error(`Data read length must be between 1 and ${size} bytes`);
  }
  setStatus('Reading data flash...');
  const data = await active.readData(length, progressLogger);
  if (data.length !== length) throw new Error(`Data read length mismatch: expected ${length}, got ${data.length}`);
  const url = URL.createObjectURL(new Blob([data], { type: 'application/octet-stream' }));
  try {
    const link = document.createElement('a');
    const name = (active.info.chip?.name ?? 'wch').replace(/[^a-z0-9._-]/gi, '_');
    link.href = url;
    link.download = `${name}-data.bin`;
    document.body.appendChild(link);
    link.click();
    link.remove();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  appendLog(`Downloaded ${formatBytes(data.length)} from data flash`);
  setStatus('Data flash downloaded');
}

async function writeData() {
  const active = requireFlasher();
  const size = dataFlashSize(active.info.chip);
  const file = dataFileEl.files?.[0];
  if (!file) throw new Error('Choose a binary data file first');
  if (!size || !Number.isSafeInteger(file.size) || file.size < 1 || file.size > size) {
    throw new Error(`Data file must contain between 1 and ${size} bytes`);
  }
  if (!confirmAction(`Write ${file.name} (${formatBytes(file.size)}) to data flash on ${active.info.name} from address 0? Existing data may be overwritten. Data is not erased first.`)) return;
  setStatus(`Writing data from ${file.name}...`);
  const data = new Uint8Array(await file.arrayBuffer());
  if (data.length !== file.size) throw new Error('Data file size changed while reading');
  await active.writeData(data, progressLogger);
  appendLog(`Wrote ${formatBytes(data.length)} to data flash`);
  setStatus('Data flash written');
}

async function eraseData() {
  const active = requireFlasher();
  const size = dataFlashSize(active.info.chip);
  if (!size || Math.ceil(size / SECTOR_SIZE) > 0xff) throw new Error('Data flash erase is not supported for this device');
  if (!confirmAction(`Erase all ${formatBytes(size)} of advertised data flash on ${active.info.name}? Existing data will be lost.`)) return;
  setStatus('Erasing data flash...');
  const sectors = await active.eraseData(progressLogger);
  appendLog(`Erased ${sectors} data flash sectors`);
  setStatus('Data flash erased');
}

async function run(action, label) {
  if (busy) return;
  busy = true;
  lastProgress = { phase: '', bucket: -1 };
  refreshControls();
  try {
    await action();
  } catch (error) {
    setStatus('Error');
    const message = error instanceof Error ? error.message : String(error);
    appendLog(`${label} failed: ${message}`, true);
  } finally {
    busy = false;
    refreshControls();
  }
}

connectUsbBtn.addEventListener('click', () => run(() => connect('WebUSB'), 'WebUSB connect'));
connectSerialBtn.addEventListener('click', () => run(() => connect('Web Serial'), 'WebSerial connect'));
disconnectBtn.addEventListener('click', () => run(disconnect, 'Disconnect'));
readConfigBtn.addEventListener('click', () => run(readConfig, 'Read config'));
resetConfigBtn.addEventListener('click', () => run(resetConfig, 'Reset config'));
enableDebugBtn.addEventListener('click', () => run(enableDebug, 'Enable debug'));
unprotectBtn.addEventListener('click', () => run(unprotectDevice, 'Unprotect'));
resetDeviceBtn.addEventListener('click', () => run(resetDevice, 'Reset device'));
flashBtn.addEventListener('click', () => run(flash, 'Flash'));
verifyFirmwareBtn.addEventListener('click', () => run(verifyFirmware, 'Verify firmware'));
eraseCodeBtn.addEventListener('click', () => run(eraseCode, 'Erase code flash'));
readDataBtn.addEventListener('click', () => run(readData, 'Read data'));
writeDataBtn.addEventListener('click', () => run(writeData, 'Write data'));
eraseDataBtn.addEventListener('click', () => run(eraseData, 'Erase data'));
firmwareEl.addEventListener('change', refreshControls);
dataFileEl.addEventListener('change', refreshControls);

refreshControls();
renderDevice();
setStatus('Idle');
appendLog('Ready. Use Connect to begin.');
