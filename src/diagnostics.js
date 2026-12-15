export function logEvent(logger, level, event, context = {}) {
  logger[level](JSON.stringify({ level, event, ...context }));
}
