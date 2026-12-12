// Realtime only shortens the wait. Every wakeup runs the engine's normal
// hello and cursor-based pull, including rejoins and policy-only changes.
function createPullSchedule({ timers, now, powerMonitor, focusSource, hasWindow, online, wake }) {
  let wasOnline = online();
  let lastFocus = -Infinity;
  let lastBackup = now();
  function focus() {
    if (now() - lastFocus < 30000) return;
    lastFocus = now();
    wake();
  }
  // Reuse the existing connectivity check so closing the last window or
  // unplugging power also changes the interval without another timer.
  const timer = timers.setInterval(() => {
    const connected = online();
    const interval = powerMonitor?.isOnBatteryPower?.() && !hasWindow() ? 900000 : 300000;
    if ((connected && !wasOnline) || now() - lastBackup >= interval) {
      lastBackup = now();
      wake();
    }
    wasOnline = connected;
  }, 5000);
  timer.unref?.();
  powerMonitor?.on("resume", wake);
  focusSource?.on("browser-window-focus", focus);
  return () => {
    timers.clearInterval(timer);
    powerMonitor?.off("resume", wake);
    focusSource?.off("browser-window-focus", focus);
  };
}

module.exports = { createPullSchedule };
