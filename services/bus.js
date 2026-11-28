// App-wide event bus. Services publish here; the /events route relays
// everything to open dashboards over Server-Sent Events.
const { EventEmitter } = require("events");

const bus = new EventEmitter();
bus.setMaxListeners(500);

module.exports = bus;
