// `severity`: the log level of a rootstock event, for a sink that ships to a
// backend with severities. A light home: it loads no package, so a sink that
// only ranks events need not load `serve` (and with it the MCP SDK).

export { ERROR_EVENTS, eventSeverity } from "../serve/severity.ts";
