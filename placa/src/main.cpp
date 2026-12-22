// Puente ESP32-S3: recoge tickets del servidor por wifi y los manda a la impresora por USB (modo host).
//
// Luz:  ROJO    = ni wifi ni impresora
//       AZUL    = la impresora bien, pero falta wifi (o no llega al servidor)
//       MORADO  = hay wifi, pero no ve la impresora (o no tiene papel)
//       VERDE   = todo bien
#include <Arduino.h>
#include <WiFi.h>
#include <NetworkClientSecure.h>
#include <HTTPClient.h>
#include <HTTPUpdate.h>
#include <Preferences.h>
#include <WiFiManager.h>
#include <vector>
#include "usb/usb_host.h"
#include "secrets.h"
#include "roots.h"

#define FW_VERSION 4

// ------------------------------------------------------------------ USB (impresora)
static usb_host_client_handle_t client;
static usb_device_handle_t dev = NULL;
static usb_transfer_t *xfer = NULL, *xferIn = NULL;
static uint8_t epOut = 0, epIn = 0, ifNum = 0;
static uint16_t mpsIn = 64;
static volatile bool printerReady = false;
static volatile uint8_t pendQ[8]; static volatile uint8_t pendN = 0;
static volatile bool devGone = false;
static SemaphoreHandle_t xferSem, inSem;
static volatile bool xferOk = false, inOk = false;
static volatile int inLen = 0;

// ------------------------------------------------------------------ estado general
static bool serverOk = false;      // ultima llamada al servidor fue bien
static int paper = -1;             // 1 hay papel, 0 sin papel, -1 no se sabe
static Preferences prefs;
static String printedIds;          // ultimos ids impresos, separados por comas (para no reimprimir)

static void led(uint8_t r, uint8_t g, uint8_t b) {
#ifdef RGB_BUILTIN
  static uint32_t last = 0xffffffff; uint32_t v = (r << 16) | (g << 8) | b;
  if (v != last) { last = v; rgbLedWrite(RGB_BUILTIN, r, g, b); }
#endif
}
static void updateLed() {
  bool imp = printerReady && paper != 0;
  bool net = WiFi.status() == WL_CONNECTED && serverOk;
  if (imp && net) led(0, 40, 0);          // verde
  else if (imp) led(0, 0, 40);            // azul: falta wifi
  else if (net) led(30, 0, 40);           // morado: falta impresora
  else led(40, 0, 0);                     // rojo: falta todo
}

static void clientCb(const usb_host_client_event_msg_t *msg, void *) {
  if (msg->event == USB_HOST_CLIENT_EVENT_NEW_DEV) { if (pendN < 8) pendQ[pendN++] = msg->new_dev.address; }
  else if (msg->event == USB_HOST_CLIENT_EVENT_DEV_GONE) { if (msg->dev_gone.dev_hdl == dev) devGone = true; }
}
static void xferCb(usb_transfer_t *t) { xferOk = (t->status == USB_TRANSFER_STATUS_COMPLETED); xSemaphoreGive(xferSem); }
static void inCb(usb_transfer_t *t) { inOk = (t->status == USB_TRANSFER_STATUS_COMPLETED); inLen = t->actual_num_bytes; xSemaphoreGive(inSem); }

static void openPrinter(uint8_t addr) {
  if (dev) return;
  if (usb_host_device_open(client, addr, &dev) != ESP_OK) { Serial.println("USB: no pude abrir el dispositivo"); dev = NULL; return; }
  const usb_device_desc_t *dd; usb_host_get_device_descriptor(dev, &dd);
  Serial.printf("USB: dispositivo %04x:%04x\n", dd->idVendor, dd->idProduct);
  const usb_config_desc_t *cfg;
  usb_host_get_active_config_descriptor(dev, &cfg);
  int off = 0; bool inIf = false, found = false; epOut = 0; epIn = 0;
  const usb_standard_desc_t *d = (const usb_standard_desc_t *)cfg;
  while ((d = usb_parse_next_descriptor(d, cfg->wTotalLength, &off))) {
    if (d->bDescriptorType == USB_B_DESCRIPTOR_TYPE_INTERFACE) {
      const usb_intf_desc_t *i = (const usb_intf_desc_t *)d;
      inIf = !found && (i->bInterfaceClass == 0x07 || i->bInterfaceClass == 0xFF);
      if (inIf) ifNum = i->bInterfaceNumber;
    } else if (d->bDescriptorType == USB_B_DESCRIPTOR_TYPE_ENDPOINT && inIf) {
      const usb_ep_desc_t *e = (const usb_ep_desc_t *)d;
      if ((e->bmAttributes & 0x03) != 0x02) continue;   // solo bulk
      if (e->bEndpointAddress & 0x80) { if (!epIn) { epIn = e->bEndpointAddress; mpsIn = e->wMaxPacketSize; } }
      else if (!epOut) epOut = e->bEndpointAddress;
      if (epOut) found = true;
    }
  }
  if (!epOut) { Serial.println("USB: no es una impresora"); usb_host_device_close(client, dev); dev = NULL; return; }
  if (usb_host_interface_claim(client, dev, ifNum, 0) != ESP_OK) { Serial.println("USB: no pude reservar la interfaz"); usb_host_device_close(client, dev); dev = NULL; return; }
  paper = -1;
  printerReady = true;
  Serial.printf("USB: IMPRESORA LISTA (interfaz %d, salida %02x, entrada %02x)\n", ifNum, epOut, epIn);
}

static void closePrinter() {
  printerReady = false;
  if (dev) { usb_host_interface_release(client, dev, ifNum); usb_host_device_close(client, dev); dev = NULL; }
  epOut = epIn = 0;
  Serial.println("USB: impresora desconectada");
}

static bool enumFilter(const usb_device_desc_t *, uint8_t *) { return true; }   // necesario: sin esto la enumeracion se corta

static void usbLibTask(void *) { for (;;) { uint32_t f; usb_host_lib_handle_events(portMAX_DELAY, &f); } }
static void usbClientTask(void *) {
  for (;;) {
    usb_host_client_handle_events(client, pdMS_TO_TICKS(500));
    if (devGone) { devGone = false; closePrinter(); }
    for (uint8_t i = 0; i < pendN; i++) openPrinter(pendQ[i]);
    pendN = 0;
  }
}

static bool usbWrite(const uint8_t *data, size_t len) {
  const size_t CH = 512;
  for (size_t o = 0; o < len && printerReady; ) {
    size_t n = min(CH, len - o);
    memcpy(xfer->data_buffer, data + o, n);
    xfer->num_bytes = n; xfer->device_handle = dev; xfer->bEndpointAddress = epOut;
    xfer->callback = xferCb; xfer->context = NULL; xfer->timeout_ms = 0;
    if (usb_host_transfer_submit(xfer) != ESP_OK) return false;
    if (xSemaphoreTake(xferSem, pdMS_TO_TICKS(15000)) != pdTRUE || !xferOk) return false;
    o += n;
  }
  return printerReady;
}

// Pregunta a la impresora por el papel (ESC/POS: DLE EOT 4). 1 = hay, 0 = no hay, -1 = no contesta.
static int queryPaper() {
  if (!printerReady || !epIn) return -1;
  static const uint8_t q[] = {0x10, 0x04, 0x04};
  if (!usbWrite(q, sizeof q)) return -1;
  xferIn->num_bytes = mpsIn; xferIn->device_handle = dev; xferIn->bEndpointAddress = epIn;
  xferIn->callback = inCb; xferIn->context = NULL; xferIn->timeout_ms = 0;
  if (usb_host_transfer_submit(xferIn) != ESP_OK) return -1;
  if (xSemaphoreTake(inSem, pdMS_TO_TICKS(800)) != pdTRUE) {
    // no contesta: cancelar la lectura pendiente
    usb_host_endpoint_halt(dev, epIn); usb_host_endpoint_flush(dev, epIn); usb_host_endpoint_clear(dev, epIn);
    xSemaphoreTake(inSem, pdMS_TO_TICKS(500));
    return -1;
  }
  if (!inOk || inLen < 1) return -1;
  uint8_t s = xferIn->data_buffer[inLen - 1];
  if ((s & 0x93) != 0x12) return -1;          // no es una respuesta de estado valida
  return (s & 0x60) ? 0 : 1;                  // bits 5-6 = papel agotado
}

// ------------------------------------------------------------------ no reimprimir
static bool alreadyPrinted(const String &id) { return id.length() && printedIds.indexOf(id) >= 0; }
static void rememberPrinted(const String &id) {
  printedIds = id + "," + printedIds;
  int n = 0;
  for (int i = 0; i < (int)printedIds.length(); i++) if (printedIds[i] == ',' && ++n == 30) { printedIds = printedIds.substring(0, i); break; }
  prefs.putString("ids", printedIds);
}

// ------------------------------------------------------------------ red
static void secure(NetworkClientSecure &net) { net.setCACert(ROOT_CAS); net.setTimeout(40); }

static void checkUpdate() {
  NetworkClientSecure net; secure(net);
  HTTPClient h; h.begin(net, String(SERVER_URL) + "/fw/version");
  h.addHeader("x-bridge-key", BRIDGE_KEY);
  int code = h.GET();
  int v = code == 200 ? h.getString().toInt() : 0;
  h.end();
  Serial.printf("OTA: servidor %d (codigo %d), yo %d\n", v, code, FW_VERSION);
  if (v <= FW_VERSION) return;
  NetworkClientSecure n2; secure(n2);
  httpUpdate.rebootOnUpdate(true);
  httpUpdate.setLedPin(-1);
  t_httpUpdate_return r = httpUpdate.update(n2, String(SERVER_URL) + "/fw/bin", String(FW_VERSION),
                                            [](HTTPClient *c) { c->addHeader("x-bridge-key", BRIDGE_KEY); });
  Serial.printf("OTA: resultado %d %s\n", (int)r, httpUpdate.getLastErrorString().c_str());
}

static void startWifi() {
  WiFiManager wm;
  wm.setDebugOutput(false);
  wm.setConfigPortalTimeout(180);    // el portal se cierra solo a los 3 min...
  wm.setConnectTimeout(30);
  wm.setConnectRetries(3);
  wm.setWiFiAutoReconnect(true);
  std::vector<const char *> menu = {"wifi", "exit"};
  wm.setMenu(menu);
  Serial.println("WiFi: conectando (si no puede, abre la red '" AP_NAME "' con contrasena)");
  if (!wm.autoConnect(AP_NAME, AP_PASS)) {
    Serial.println("WiFi: sin wifi, reinicio y vuelvo a probar");   // ...y vuelve a intentar la wifi guardada. Para siempre.
    delay(200); ESP.restart();
  }
  WiFi.softAPdisconnect(true);
  WiFi.mode(WIFI_STA);               // que no quede ninguna red propia abierta
  WiFi.setAutoReconnect(true);
  Serial.print("WiFi OK, IP "); Serial.println(WiFi.localIP());
}

// ------------------------------------------------------------------ arranque
void setup() {
  Serial.begin(115200);
  delay(300);
  Serial.printf("\n== Puente de tickets v%d ==\n", FW_VERSION);
  led(40, 0, 0);
  xferSem = xSemaphoreCreateBinary(); inSem = xSemaphoreCreateBinary();
  prefs.begin("tickets", false);
  printedIds = prefs.getString("ids", "");

  usb_host_config_t hc = {}; hc.intr_flags = ESP_INTR_FLAG_LEVEL1; hc.enum_filter_cb = enumFilter;
  usb_host_install(&hc);
  usb_host_client_config_t cc = {}; cc.is_synchronous = false; cc.max_num_event_msg = 5;
  cc.async.client_event_callback = clientCb; cc.async.callback_arg = NULL;
  usb_host_client_register(&cc, &client);
  usb_host_transfer_alloc(1024, 0, &xfer);
  usb_host_transfer_alloc(512, 0, &xferIn);
  xTaskCreatePinnedToCore(usbLibTask, "usblib", 4096, NULL, 10, NULL, 0);
  xTaskCreatePinnedToCore(usbClientTask, "usbcli", 6144, NULL, 9, NULL, 0);

  startWifi();
  checkUpdate();
}

// Lee todo el cuerpo como bytes (el ticket lleva bytes 0x00). writeToStream entiende tambien respuestas "chunked".
class VecStream : public Stream {
public:
  std::vector<uint8_t> &v;
  explicit VecStream(std::vector<uint8_t> &x) : v(x) {}
  size_t write(uint8_t c) override { v.push_back(c); return 1; }
  size_t write(const uint8_t *b, size_t n) override { v.insert(v.end(), b, b + n); return n; }
  int available() override { return 0; } int read() override { return -1; } int peek() override { return -1; } void flush() override {}
};
static bool readBody(HTTPClient &http, std::vector<uint8_t> &out) {
  VecStream vs(out);
  int n = http.writeToStream(&vs);
  return n > 0 && !out.empty();
}

static void report(NetworkClientSecure &net, const String &id, bool ok) {
  for (int i = 0; i < 3; i++) {
    HTTPClient d; d.begin(net, String(SERVER_URL) + "/done/" + id + "?ok=" + (ok ? "1" : "0"));
    d.addHeader("x-bridge-key", BRIDGE_KEY);
    int c = d.POST(""); d.end();
    if (c == 200) return;
    delay(1000);
  }
}

void loop() {
  static uint32_t lastLog = 0, wifiLostAt = 0, lastUpd = millis(), lastPaper = 0;
  updateLed();

  // Si se pierde la wifi mas de 3 minutos, reinicio (vuelve a probar la guardada y, si no, abre el portal 3 min)
  if (WiFi.status() != WL_CONNECTED) {
    serverOk = false;
    if (!wifiLostAt) wifiLostAt = millis();
    else if (millis() - wifiLostAt > 180000) { Serial.println("WiFi: perdida mas de 3 min, reinicio"); delay(200); ESP.restart(); }
  } else wifiLostAt = 0;

  // Algo enchufado por USB que no contesta: reinicio y reintento
  static uint32_t badSince = 0;
  uint32_t hprt = *(volatile uint32_t *)0x60080440;
  if (!printerReady && (hprt & 1) && !(hprt & 4)) {
    if (!badSince) badSince = millis();
    else if (millis() - badSince > 6000) { Serial.println("USB: la impresora no contesta, reinicio"); delay(100); ESP.restart(); }
  } else badSince = 0;

  if (millis() - lastLog > 10000) { lastLog = millis(); Serial.printf("Estado: impresora=%d papel=%d wifi=%d servidor=%d\n", (int)printerReady, paper, WiFi.status() == WL_CONNECTED, (int)serverOk); }
  if (WiFi.status() != WL_CONNECTED) { delay(500); return; }

  if (millis() - lastUpd > 30UL * 60000) { lastUpd = millis(); checkUpdate(); }
  if (printerReady && millis() - lastPaper > 5000) { lastPaper = millis(); int p = queryPaper(); if (p >= 0 || paper != 0) paper = p; }
  int imp = !printerReady ? 0 : (paper == 0 ? 2 : 1);   // 0 sin impresora, 1 lista, 2 sin papel

  NetworkClientSecure net; secure(net);
  HTTPClient http;
  http.setTimeout(35000);
  http.begin(net, String(SERVER_URL) + "/next?wait=" + (imp == 1 ? "25" : "10") + "&v=" + FW_VERSION + "&imp=" + imp);
  http.addHeader("x-bridge-key", BRIDGE_KEY);
  const char *keys[] = {"x-job-id"}; http.collectHeaders(keys, 1);
  int code = http.GET();
  serverOk = (code == 200 || code == 204);
  updateLed();
  if (code == 200) {
    String id = http.header("x-job-id");
    std::vector<uint8_t> body;
    bool got = readBody(http, body);
    http.end();
    if (!got) { Serial.println("Trabajo incompleto, el servidor lo volvera a mandar"); return; }
    if (alreadyPrinted(id)) { Serial.printf("Trabajo %s ya impreso antes, no lo repito\n", id.c_str()); report(net, id, true); return; }
    if (imp != 1) { Serial.println("Impresora no lista: no imprimo"); return; }
    Serial.printf("Trabajo %s (%u bytes)\n", id.c_str(), (unsigned)body.size());
    bool ok = usbWrite(body.data(), body.size());
    if (ok) rememberPrinted(id);
    Serial.println(ok ? "Impreso" : "ERROR al imprimir");
    report(net, id, ok);
  } else {
    http.end();
    if (code != 204) { Serial.printf("Servidor: %d\n", code); delay(5000); }
  }
}
