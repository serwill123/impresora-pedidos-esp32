# =====================================================================
#  LA IMPRESORA DE TICKETS, CONTADA EN PYTHON
#  (Es una traducción para entenderlo. Lo que corre de verdad es:
#   placa/src/main.cpp en C++ y servidor/server.mjs en JavaScript.)
#
#   Móvil (app o web) --POST /order-->  SERVIDOR
#                                                 |  cola de tickets
#   Impresora <--USB-- PLACA ESP32 --GET /next---'
#                                   --POST /done-->  "impreso"
# =====================================================================


# ---------------------------------------------------------------------
# 1) EL "IDIOMA DE IMPRESORA" (ESC/POS)
#    La impresora no entiende "negrita" ni "centrado": entiende bytes.
#    Texto normal = se imprime. Bytes especiales = órdenes.
# ---------------------------------------------------------------------
INICIAR   = bytes([0x1B, 0x40])        # resetear la impresora
CENTRAR   = bytes([0x1B, 0x61, 1])
IZQUIERDA = bytes([0x1B, 0x61, 0])
NEGRITA   = bytes([0x1B, 0x45, 1])
NORMAL    = bytes([0x1B, 0x45, 0])
GRANDE    = bytes([0x1D, 0x21, 0x11])  # doble de alto y de ancho
PEQUENA   = bytes([0x1D, 0x21, 0x00])
AVANZAR_4 = bytes([0x1B, 0x64, 4])     # sacar 4 líneas de papel
CORTAR    = bytes([0x1D, 0x56, 0x42, 0])

ANCHO = 32  # en papel de 58 mm caben 32 letras por línea


def fila(izq, der):
    """'2 x Clásica' a la izquierda y '19,00' pegado a la derecha."""
    return izq + " " * max(1, ANCHO - len(izq) - len(der)) + der


def ticket_pedido(num, lineas, total):
    """Convierte un pedido en los bytes que se mandan a la impresora."""
    t = INICIAR
    t += CENTRAR + GRANDE + NEGRITA + "BAR DEMO\n".encode("cp858")
    t += PEQUENA + NORMAL + "Tu ciudad\n".encode("cp858") + IZQUIERDA
    t += ("-" * ANCHO + f"\nPedido N. {num}\n" + "-" * ANCHO + "\n").encode("cp858")
    for l in lineas:                                   # {"q": 2, "n": "Clásica", "t": 19.0}
        t += (fila(f"{l['q']} x {l['n']}", f"{l['t']:.2f}".replace(".", ",")) + "\n").encode("cp858")
    t += NEGRITA + (fila("TOTAL", f"{total:.2f} EUR".replace(".", ",")) + "\n").encode("cp858") + NORMAL
    t += AVANZAR_4 + CORTAR
    return t


# ---------------------------------------------------------------------
# 2) EL SERVIDOR . Como si fuera Flask.
#    Guarda los tickets en una cola y se los da a la placa cuando pregunta.
# ---------------------------------------------------------------------
import json, time, uuid
from flask import Flask, request, Response

app = Flask(__name__)
CARTA = {"clasica": ("Clásica", 9.5), "especial": ("Especial", 11),
         "bacon": ("Bacon", 11.5), "nachos": ("Nachos", 8)}
PIN = "el-pin"          # en el servidor real viene de una variable de entorno
CLAVE_PLACA = "clave-secreta"      # idem: solo la placa la conoce
trabajos = {}                      # id -> {"bytes", "estado", "hora", "enviado_a_las"}
num_pedido = 100


def guardar():
    """Escribe 'trabajos' en disco (volumen /data) para no perder nada si se reinicia."""
    ...


@app.post("/order")                # lo llama el MÓVIL al pulsar "Enviar pedido"
def pedido():
    global num_pedido
    j = request.json
    if j.get("pin") != PIN:
        return {"error": "Código incorrecto"}, 401
    # el precio lo pone el servidor, no el móvil (así nadie se lo inventa)
    lineas = [{"n": CARTA[i["id"]][0], "q": i["q"], "t": i["q"] * CARTA[i["id"]][1]}
              for i in j["items"] if i["id"] in CARTA and i["q"] > 0]
    if not lineas:
        return {"error": "El pedido está vacío"}, 400
    num_pedido += 1
    id = str(uuid.uuid4())
    trabajos[id] = {"bytes": ticket_pedido(num_pedido, lineas, sum(l["t"] for l in lineas)),
                    "estado": "pendiente", "hora": time.time(), "enviado_a_las": 0}
    guardar()
    return {"ok": True, "id": id, "num": num_pedido}


@app.get("/job/<id>")              # el MÓVIL pregunta "¿ya salió mi pedido?"
def estado(id):
    return {"state": trabajos.get(id, {}).get("estado", "desconocido")}


@app.get("/next")                  # la PLACA pregunta "¿hay algo para mí?"
def siguiente():
    if request.headers.get("x-bridge-key") != CLAVE_PLACA:
        return {"error": "no"}, 401
    for _ in range(25 * 10):       # espera hasta 25 s con la llamada abierta (long-poll)
        pendientes = sorted((t for t in trabajos.items() if t[1]["estado"] == "pendiente"),
                            key=lambda t: t[1]["hora"])
        if pendientes:
            id, t = pendientes[0]
            t["estado"], t["enviado_a_las"] = "enviado", time.time()
            guardar()
            return Response(t["bytes"], headers={"x-job-id": id})   # 200 + el ticket
        time.sleep(0.1)
    return "", 204                 # 204 = "no hay nada"


@app.post("/done/<id>")            # la PLACA avisa "impreso" (ok=1) o "error" (ok=0)
def hecho(id):
    if request.headers.get("x-bridge-key") != CLAVE_PLACA:
        return {"error": "no"}, 401
    trabajos[id]["estado"] = "impreso" if request.args.get("ok") == "1" else "error"
    guardar()
    return {"ok": True}


def limpieza_cada_10_segundos():
    """Si la placa se llevó un ticket y en 2 min no dijo 'impreso', vuelve a la cola."""
    for t in trabajos.values():
        if t["estado"] == "enviado" and time.time() - t["enviado_a_las"] > 120:
            t["estado"] = "pendiente"


# ---------------------------------------------------------------------
# 3) LA PLACA ESP32 (en C++ de verdad). setup() una vez, loop() para siempre.
# ---------------------------------------------------------------------
import requests

SERVIDOR = "https://tu-servidor.example.com"
impresora_lista = False            # se pone a True cuando el USB encuentra la impresora


def setup():
    arrancar_usb_host()            # la placa hace de "ordenador" para la impresora
    # WiFiManager: prueba la wifi guardada; si no puede, crea la red
    # "Impresora-Tickets" con una página para elegir wifi y contraseña.
    conectar_wifi_o_abrir_portal("Impresora-Tickets")


def loop():
    if not impresora_lista or not wifi_conectada():
        time.sleep(0.5)
        return

    r = requests.get(SERVIDOR + "/next?wait=25",
                     headers={"x-bridge-key": CLAVE_PLACA}, timeout=35)
    if r.status_code == 200:                       # hay un ticket
        id = r.headers["x-job-id"]
        ok = imprimir_por_usb(r.content)
        requests.post(f"{SERVIDOR}/done/{id}?ok={'1' if ok else '0'}",
                      headers={"x-bridge-key": CLAVE_PLACA})
    # si es 204 no había nada: loop() vuelve a empezar y pregunta otra vez


def imprimir_por_usb(datos):
    """Manda los bytes a la impresora en paquetes de 512 (lo máximo por envío)."""
    for i in range(0, len(datos), 512):
        if not usb_enviar(datos[i:i + 512], espera_max=15):
            return False
    return True


# Lo que en C++ son ~80 líneas difíciles (openPrinter, clientCb, usb_host_...)
# aquí sería esto: buscar el aparato USB que diga "soy una impresora" (clase 0x07)
# y quedarse con su "tubo de salida" (endpoint OUT) para mandarle los bytes.
def al_enchufar_algo_por_usb(aparato):
    global impresora_lista
    for interfaz in aparato.interfaces:
        if interfaz.clase == 0x07:                 # 0x07 = impresora
            aparato.salida = interfaz.endpoint_de_salida
            impresora_lista = True                 # luz verde
            return


if __name__ == "__main__":
    setup()
    while True:                    # esto lo hace Arduino solo, en C++ no se escribe
        loop()
