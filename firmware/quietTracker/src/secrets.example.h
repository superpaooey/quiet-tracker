// QuietTracker - settings template.
//
// 1. Copy this file and name the copy "secrets.h" (same folder).
// 2. Fill in your own values in secrets.h.
// 3. Never share or commit secrets.h (it is listed in .gitignore).

#pragma once

// ---- WiFi ----
#define WIFI_SSID      "your-wifi-name"
#define WIFI_PASSWORD  "your-wifi-password"

// ---- MQTT broker ----
// Use the IP address of the computer running the broker (Mosquitto) and the backend,
// for example "192.168.1.10". "localhost" will NOT work on the ESP32.
#define MQTT_HOST      "192.168.1.10"
#define MQTT_PORT      1883
#define MQTT_USER      ""      // leave "" if the broker has no login
#define MQTT_PASSWORD  ""
#define MQTT_USE_TLS   false   // true for a secure broker (usually port 8883)

// ---- Device identity ----
// Letters, numbers, "-" and "_" only. Every device needs its own DEVICE_ID.
#define DEVICE_ID          "qt-esp32-01"
// Must be the same as MQTT_TOPIC_PREFIX in backend/.env
#define MQTT_TOPIC_PREFIX  "quiettracker"
