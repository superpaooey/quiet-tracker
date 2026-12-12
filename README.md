# QuietTracker

Noise monitoring system. An ESP32 with a microphone measures the noise level and sends it over **MQTT**. The Node.js backend receives it, saves it in **PostgreSQL**, raises alerts, and pushes everything live to the dashboard over **WebSocket**.

```
ESP32 --MQTT--> broker (Mosquitto) --MQTT--> backend --WebSocket /ws--> dashboard
                                                 |
                                               PostgreSQL
```

## MQTT topics

| Topic | Direction | Payload |
|---|---|---|
| `quiettracker/<deviceId>/noise` | ESP32 -> backend | `{"device_id":"qt-esp32-01","db":63.4,"rssi":-55}` |
| `quiettracker/<deviceId>/status` | ESP32 -> backend | `online` (retained); broker sends `offline` (Last Will) |
| `quiettracker/<deviceId>/config` | backend -> ESP32 | `{"threshold":70}` (retained) |

## WebSocket messages (`ws://<host>:3000/ws`)

Server -> browser, always `{ "type": ..., "data": ... }`:
`snapshot`, `reading`, `device`, `alert`, `alert_ack`, `alert_ack_all`, `mqtt`.

## REST API

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/health` | server and broker status |
| GET | `/api/devices` | all devices |
| GET | `/api/devices/:id/readings?minutes=60` | saved readings |
| PATCH | `/api/devices/:id` | change `name`, `location`, `threshold_db` |
| GET | `/api/alerts?limit=50&unacknowledged=true` | alerts |
| PATCH | `/api/alerts/:id/acknowledge` | acknowledge one alert |
| POST | `/api/alerts/acknowledge-all` | acknowledge all alerts |

## Run it

1. **Install** Node.js 18+, PostgreSQL and an MQTT broker such as [Mosquitto](https://mosquitto.org/).
   Mosquitto 2.x needs a small config file to accept LAN connections:
   ```
   listener 1883
   allow_anonymous true
   ```
   then run `mosquitto -c mosquitto.conf -v`.
2. **Backend**
   ```
   cd backend
   cp .env.example .env      # set DB_PASSWORD (and MQTT_URL if the broker is elsewhere)
   npm install
   npm start
   ```
   The backend creates the configured database and applies `database/schema.sql` automatically.
3. **Dashboard**: open <http://localhost:3000>.
4. **Firmware**
   - Arduino IDE: install the ESP32 board package and the **PubSubClient** library.
   - Open `firmware/quietTracker/quietTracker.ino`, edit `secrets.h` (WiFi, broker IP, device id).
     `secret.example.h` is the template.
   - Wiring: mic `VCC -> 3V3`, `GND -> GND`, `OUT -> GPIO34`.
   - Upload and open the Serial Monitor at 115200.

## Test without the ESP32

```
mosquitto_pub -t quiettracker/qt-test/status -m online
mosquitto_pub -t quiettracker/qt-test/noise -m '{"db": 55.2}'
mosquitto_pub -t quiettracker/qt-test/noise -m '{"db": 78.4}'   # above 70 dB -> alert
```

## Database

QuietTracker uses PostgreSQL through the Node.js `pg` package.

| Environment variable | Default | Purpose |
|---|---|---|
| `DB_HOST` | `localhost` | PostgreSQL host |
| `DB_PORT` | `5433` | PostgreSQL port |
| `DB_USER` | `postgres` | PostgreSQL login |
| `DB_PASSWORD` | empty | PostgreSQL password |
| `DB_NAME` | `quiettracker` | Database name |

Set these values in `backend/.env`. The database name must contain only letters, numbers, and underscores.

When the backend starts, it:

1. connects to the PostgreSQL `postgres` maintenance database;
2. creates `DB_NAME` if it does not exist;
3. applies `database/schema.sql`; and
4. creates or updates the required tables and indexes.

The schema contains:

- `devices`: ESP32 devices, names, locations, thresholds, and current status;
- `readings`: saved noise measurements with a device foreign key;
- `alerts`: noise alerts and acknowledgment state.

The PostgreSQL login must be able to connect to the `postgres` database and, if `DB_NAME` is missing, create databases. The live dashboard receives readings immediately, while database storage applies `READING_SAVE_INTERVAL_MS` and also saves readings while the room is above the configured threshold. Readings older than `READING_RETENTION_DAYS` are pruned periodically.

## Notes

- The dB value is an estimate. Calibrate `CAL_OFFSET_DB` in the sketch against a phone sound-meter app.
- A public broker (e.g. `broker.hivemq.com`) is shared with everyone: change `MQTT_TOPIC_PREFIX` to something unique (in both `.env` and `secrets.h`), or better, use your own broker with a login.
- The live view gets every reading (1 per second). The database stores one every 5 seconds, and every reading while the room is too loud. Readings older than 30 days are deleted.

## Folders

```
backend/    Express + MQTT + WebSocket server
database/   schema.sql (applied automatically by the backend)
firmware/   ESP32 sketch
frontend/   dashboard (plain HTML, CSS, JavaScript)
```
