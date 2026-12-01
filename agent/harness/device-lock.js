export function createDeviceLock() {
  const locked = new Set();
  return {
    isLocked: deviceId => locked.has(deviceId),
    tryAcquire(deviceId) {
      if (locked.has(deviceId)) return false;
      locked.add(deviceId);
      return true;
    },
    release(deviceId) {
      if (deviceId != null) locked.delete(deviceId);
    },
    size: () => locked.size
  };
}
