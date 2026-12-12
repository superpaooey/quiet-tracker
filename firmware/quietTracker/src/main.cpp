/*
 * QuietTracker - KY-037 / KY-038 analog sound sensor + ESP32 + MQTT
 *
 * Integrated with the existing QuietTracker system:
 * ESP32 -> MQTT broker -> Node.js backend -> MySQL + WebSocket -> dashboard
 *
 * The sensor's analog output is measured using RMS with its DC bias removed.
 * The ESP32 publishes readings continuously so the dashboard meter and chart
 * stay live. The backend applies the dashboard-configured dB threshold and
 * creates/records alerts. This sketch does NOT connect directly to Supabase.
 *
 * Hardware:
 *   KY-037 / KY-038 VCC -> ESP32 3V3
 *   KY-037 / KY-038 GND -> ESP32 GND
 *   KY-037 / KY-038 AO  -> ESP32 GPIO34
 *   Sensor DO           -> not used
 *
 *   Red LED    -> GPIO25 -> 220 ohm resistor -> LED -> GND
 *   Yellow LED -> GPIO26 -> 220 ohm resistor -> LED -> GND
 *   Green LED  -> GPIO27 -> 220 ohm resistor -> LED -> GND
 *
 * Required Arduino library: PubSubClient by Nick O'Leary
 * Serial Monitor: 115200 baud
 */

#include <WiFi.h>
#include <PubSubClient.h>
#include <math.h>
#include <string.h>
#include "secrets.h"

#if MQTT_USE_TLS
  #include <WiFiClientSecure.h>
  WiFiClientSecure netClient;
#else
  WiFiClient netClient;
#endif

PubSubClient mqtt(netClient);

// -------------------- Hardware pins --------------------
const int MIC_PIN = 34;       // Analog output (AO) from KY-037/KY-038
const int LED_RED = 25;
const int LED_YELLOW = 26;
const int LED_GREEN = 27;

// -------------------- Measurement / publishing --------------------
const unsigned long SAMPLE_WINDOW_MS = 50;
const unsigned long PUBLISH_INTERVAL_MS = 1000;
const unsigned long WIFI_RETRY_MS = 10000;
const unsigned long MQTT_RETRY_MS = 5000;

// Estimated dB calibration offset. Calibrate against a sound-meter app.
const float DB_OFFSET = 25.0;
const float DB_FLOOR = 30.0;
const float DB_CEILING = 110.0;
const float DEFAULT_THRESHOLD_DB = 70.0;
const float SMOOTHING_FACTOR = 0.35;

// -------------------- State --------------------
float thresholdDb = DEFAULT_THRESHOLD_DB;
float smoothedDb = 0.0;
bool hasSmoothedReading = false;

double dbSum = 0.0;
uint32_t dbCount = 0;

unsigned long lastPublishMs = 0;
unsigned long lastWifiAttemptMs = 0;
unsigned long lastMqttAttemptMs = 0;
bool triedMqttOnce = false;

char topicNoise[96];
char topicStatus[96];
char topicConfig[96];
char clientId[64];

// -------------------- Wi-Fi status LEDs --------------------
void setWifiLed(bool red, bool yellow, bool green) {
  digitalWrite(LED_RED, red ? HIGH : LOW);
  digitalWrite(LED_YELLOW, yellow ? HIGH : LOW);
  digitalWrite(LED_GREEN, green ? HIGH : LOW);
}

void connectWifi() {
  WiFi.mode(WIFI_STA);
  setWifiLed(false, true, false);
  Serial.printf("[wifi] connecting to %s ", WIFI_SSID);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);

  unsigned long start = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - start < 20000) {
    delay(250);
    Serial.print(".");
  }

  if (WiFi.status() == WL_CONNECTED) {
    setWifiLed(false, false, true);
    Serial.printf("\n[wifi] connected, IP %s\n", WiFi.localIP().toString().c_str());
  } else {
    setWifiLed(true, false, false);
    Serial.println("\n[wifi] connection failed; will retry");
  }
}

void ensureWifi() {
  if (WiFi.status() == WL_CONNECTED) {
    setWifiLed(false, false, true);
    return;
  }

  setWifiLed(true, false, false);
  if (millis() - lastWifiAttemptMs < WIFI_RETRY_MS) return;

  lastWifiAttemptMs = millis();
  Serial.println("[wifi] retrying connection...");
  WiFi.disconnect();
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  setWifiLed(false, true, false);
}

// -------------------- Sensor measurement --------------------
// RMS of the signal around its own average removes the microphone's DC bias.
float measureWindowDb() {
  double sum = 0.0;
  double sumSq = 0.0;
  uint32_t n = 0;
  unsigned long start = millis();

  while (millis() - start < SAMPLE_WINDOW_MS) {
    int value = analogRead(MIC_PIN);
    sum += value;
    sumSq += (double)value * (double)value;
    n++;
  }

  if (n < 2) return DB_FLOOR;

  double mean = sum / n;
  double variance = (sumSq / n) - (mean * mean);
  if (variance < 1.0) variance = 1.0;

  float rms = (float)sqrt(variance);
  float db = 20.0f * log10f(rms) + DB_OFFSET;
  return constrain(db, DB_FLOOR, DB_CEILING);
}

// -------------------- MQTT --------------------
void onMqttMessage(char* topic, byte* payload, unsigned int length) {
  if (strcmp(topic, topicConfig) != 0) return;

  char message[128];
  unsigned int n = length < sizeof(message) - 1 ? length : sizeof(message) - 1;
  memcpy(message, payload, n);
  message[n] = '\0';

  // Dashboard/backend sends: {"threshold":70}
  const char* key = strstr(message, "\"threshold\"");
  if (!key) return;

  const char* colon = strchr(key, ':');
  if (!colon) return;

  float value = atof(colon + 1);
  if (value >= 30.0f && value <= 120.0f) {
    thresholdDb = value;
    Serial.printf("[mqtt] dashboard noise limit updated: %.1f dB\n", thresholdDb);
  }
}

void ensureMqtt() {
  if (mqtt.connected() || WiFi.status() != WL_CONNECTED) return;
  if (triedMqttOnce && millis() - lastMqttAttemptMs < MQTT_RETRY_MS) return;

  triedMqttOnce = true;
  lastMqttAttemptMs = millis();

  const char* user = strlen(MQTT_USER) > 0 ? MQTT_USER : nullptr;
  const char* pass = strlen(MQTT_USER) > 0 ? MQTT_PASSWORD : nullptr;

  Serial.printf("[mqtt] connecting to %s:%d ... ", MQTT_HOST, MQTT_PORT);

  // Broker publishes "offline" if this device disconnects unexpectedly.
  if (mqtt.connect(clientId, user, pass, topicStatus, 1, true, "offline")) {
    Serial.println("connected");
    mqtt.publish(topicStatus, "online", true);
    mqtt.subscribe(topicConfig, 1);
  } else {
    Serial.printf("failed (state %d)\n", mqtt.state());
  }
}

void publishReading() {
  lastPublishMs = millis();
  if (dbCount == 0) return;

  float averageDb = (float)(dbSum / dbCount);
  dbSum = 0.0;
  dbCount = 0;

  if (!mqtt.connected()) {
    Serial.printf("[sensor] %.1f dB (MQTT disconnected; not sent)\n", averageDb);
    return;
  }

  char payload[160];
  snprintf(payload, sizeof(payload),
           "{\"device_id\":\"%s\",\"db\":%.1f,\"rssi\":%d,\"uptime_s\":%lu}",
           DEVICE_ID, averageDb, WiFi.RSSI(), millis() / 1000UL);

  bool sent = mqtt.publish(topicNoise, payload);
  Serial.printf("[mqtt] %s | %.1f dB | dashboard limit %.1f dB%s\n",
                sent ? "reading sent" : "publish failed",
                averageDb,
                thresholdDb,
                averageDb >= thresholdDb ? " | ABOVE LIMIT" : "");
}

// -------------------- Arduino setup / loop --------------------
void setup() {
  Serial.begin(115200);
  delay(200);

  pinMode(LED_RED, OUTPUT);
  pinMode(LED_YELLOW, OUTPUT);
  pinMode(LED_GREEN, OUTPUT);
  setWifiLed(false, false, false);

  analogReadResolution(12);
  analogSetPinAttenuation(MIC_PIN, ADC_11db);

  snprintf(topicNoise, sizeof(topicNoise), "%s/%s/noise", MQTT_TOPIC_PREFIX, DEVICE_ID);
  snprintf(topicStatus, sizeof(topicStatus), "%s/%s/status", MQTT_TOPIC_PREFIX, DEVICE_ID);
  snprintf(topicConfig, sizeof(topicConfig), "%s/%s/config", MQTT_TOPIC_PREFIX, DEVICE_ID);
  snprintf(clientId, sizeof(clientId), "%s-%04X",
           DEVICE_ID, (uint16_t)(ESP.getEfuseMac() >> 32));

  Serial.println("\nQuietTracker sound sensor starting");
  Serial.printf("[device] id: %s\n", DEVICE_ID);
  Serial.println("[sensor] KY-037/KY-038 analog AO on GPIO34");
  Serial.println("[sensor] RMS measurement with DC-bias removal");

  connectWifi();

#if MQTT_USE_TLS
  // For production, replace setInsecure() with the broker CA certificate.
  netClient.setInsecure();
#endif

  mqtt.setServer(MQTT_HOST, MQTT_PORT);
  mqtt.setCallback(onMqttMessage);
  mqtt.setKeepAlive(15);
  mqtt.setBufferSize(256);

  lastPublishMs = millis();
}

void loop() {
  ensureWifi();
  ensureMqtt();
  mqtt.loop();

  float measuredDb = measureWindowDb();

  if (!hasSmoothedReading) {
    smoothedDb = measuredDb;
    hasSmoothedReading = true;
  } else {
    smoothedDb += SMOOTHING_FACTOR * (measuredDb - smoothedDb);
  }

  dbSum += smoothedDb;
  dbCount++;

  if (millis() - lastPublishMs >= PUBLISH_INTERVAL_MS) {
    publishReading();
  }

  // LEDs show Wi-Fi connection state only.
  // The backend creates dashboard alerts using the configured threshold.
  if (WiFi.status() == WL_CONNECTED) {
    setWifiLed(false, false, true);
  } else {
    setWifiLed(true, false, false);
  }
}
