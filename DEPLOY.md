# Deploying QuietTracker (Render + HiveMQ Cloud)

1. **MQTT broker** - create a free HiveMQ Cloud Serverless cluster, add a username/password
   (publish + subscribe). Note the host and TLS port **8883**.
2. **Postgres** - on Render: New -> PostgreSQL. Copy the **Internal Database URL**.
3. **Web service** - on Render: New -> Web Service, connect this repo.
   - Root Directory: *(leave blank)*
   - Build Command: `cd backend && npm install`
   - Start Command: `cd backend && npm start`
   - Environment variables:
     ```
     DATABASE_URL=<Internal Database URL>
     MQTT_URL=mqtts://<your-cluster>.hivemq.cloud:8883
     MQTT_USERNAME=<HiveMQ username>
     MQTT_PASSWORD=<HiveMQ password>
     MQTT_TOPIC_PREFIX=<unique prefix, e.g. qt-yourname-7391>
     ```
     Add `DB_SSL=true` only if you use the External database URL.
4. **Firmware** - copy `firmware/quietTracker/src/secrets.example.h` to `secrets.h` and set
   WiFi, `MQTT_HOST` (HiveMQ host), `MQTT_PORT 8883`, `MQTT_USER`, `MQTT_PASSWORD`,
   `MQTT_USE_TLS true`, and the same `MQTT_TOPIC_PREFIX`. Flash the ESP32.
5. **Check** - open `https://<service>.onrender.com` and `/api/health`
   (should show `"mqtt_connected": true`).

Notes: free Render services sleep when idle (this drops the MQTT/WebSocket connection);
the REST API has no authentication.
