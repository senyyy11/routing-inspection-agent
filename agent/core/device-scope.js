export function validateDeviceScope(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { scope, device_ids: ids } = value;
  if (!['all', 'one', 'many'].includes(scope) || !Array.isArray(ids) || ids.length > 50
    || ids.some(id => typeof id !== 'string' || !id.trim() || id.length > 100)) return null;
  if (scope === 'all' ? ids.length !== 0 : scope === 'one' ? ids.length !== 1 : ids.length < 2) return null;
  return { scope, device_ids: ids.map(id => id.trim()) };
}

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
