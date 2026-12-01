import { validateDeviceScope } from '../llm/output-validator.js';

export { validateDeviceScope };

export function resolveDeviceScope(catalog, requested, defaultId, single = false) {
  const names = catalog.devices.map(device => device.name).join('、');
  const selection = validateDeviceScope(requested ?? { scope: 'one', device_ids: [defaultId] });
  if (!selection || (single && selection.scope !== 'one')) {
    return { error: single ? `这个操作需要指定一台设备，可选设备有${names}。` : `请明确要查询的设备，可选设备有${names}。` };
  }
  if (selection.scope === 'all') return { devices: catalog.devices };
  const devices = new Map();
  for (const name of selection.device_ids) {
    const device = catalog.devices.find(item => item.id === name || item.name === name || item.aliases?.includes(name));
    if (!device) return { error: `没找到设备「${name}」，当前可选设备有${names}。` };
    devices.set(device.id, device);
  }
  return { devices: [...devices.values()] };
}
