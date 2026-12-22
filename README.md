# Impresora de pedidos por internet

Los pedidos de la web de un bar salen solos, en papel, en la impresora de tickets de la cocina. En el bar solo hace falta corriente y wifi: ni ordenador encendido, ni tocar el router.

![La app de prueba, la placa ESP32 encendida y el ticket de un pedido de ejemplo](docs/fotos/portada.jpg)

Instalado en un bar en diciembre de 2026 y conectado a la web de pedidos de otro desarrollador.

`ESP32-S3` · `C++` · `Node.js` · `API REST` · `ESC/POS`

## El problema

Las impresoras de tickets baratas solo tienen USB: necesitan un ordenador al lado. Este proyecto lo cambia por una placa ESP32-S3, que hace de ordenador para la impresora y va a buscar los pedidos a un servidor en la nube.

## Cómo funciona

```mermaid
flowchart LR
  W[Web del bar] -- "POST /api/v1/pedidos" --> S[Servidor<br>Node.js]
  S -- "ticket en ESC/POS" --> P[Placa<br>ESP32-S3]
  P -- "¿hay algo para mí?" --> S
  P -- USB --> I[Impresora<br>de tickets]
```

1. La web manda el pedido al servidor: número, mesa, platos y total.
2. El servidor le da forma de ticket y lo guarda en una cola.
3. La placa lo recoge, lo manda a la impresora por USB y avisa de que ha salido.

La web no sabe nada de impresoras. Si el bar quiere otro formato, se cambia en el servidor.

## Decisiones de diseño

**La placa pregunta al servidor, y no al revés.** Así no hay que abrir puertos en el router ni saber la IP del bar, y funciona en cualquier wifi. Para no perder tiempo usa *long polling*: el servidor deja la pregunta abierta hasta 25 segundos y contesta en cuanto entra un pedido. En las pruebas, de mandar el pedido a imprimirlo pasaron entre 0,3 y 2 segundos.

**Un pedido no se pierde.**
- La cola se guarda en disco y sobrevive a un reinicio del servidor.
- Si la placa recoge un pedido y no confirma en 2 minutos, vuelve a la cola.
- Sin wifi, sin impresora o sin papel, el pedido espera y sale cuando todo vuelve.

**Un pedido no sale repetido.**
- El servidor reconoce el número de pedido: si la web lo manda dos veces, solo se imprime uno.
- La placa recuerda los últimos 30 tickets impresos, aunque se vaya la luz.

Queda un caso límite: si se corta la corriente justo mientras imprime, ese ticket puede salir dos veces. Es a propósito, porque en una cocina es peor perder un pedido que repetirlo.

**Se arregla sola.** Si la wifi se cae, la placa reintenta sin parar. Si no lo consigue, abre su propia red para que alguien le ponga la wifi desde el móvil. También se actualiza por internet.

## La luz de la placa

| Color | Qué pasa |
|---|---|
| 🟢 Verde | Todo bien |
| 🔵 Azul | Se ha caído la wifi o no llega al servidor |
| 🟣 Morado | No ve la impresora, o no tiene papel |
| 🔴 Rojo | Arrancando, esperando a que le pongan una wifi, o sin wifi ni impresora |

## Qué hay en cada carpeta

| Carpeta | Contenido |
|---|---|
| [`servidor/`](servidor) | Cola de pedidos, API, formato del ticket y una app de prueba. Sin dependencias. |
| [`placa/`](placa) | Programa de la ESP32-S3 en C++ (PlatformIO) |
| [`docs/api.md`](docs/api.md) | Cómo mandar pedidos desde otra web |
| [`docs/explicado_en_python.py`](docs/explicado_en_python.py) | Todo el sistema contado en Python, para entenderlo sin saber C++ |

## Montarlo

**Material:** una placa ESP32-S3 con dos puertos USB-C (probado con una N16R8), una impresora térmica USB con ESC/POS y un cable de USB-C a USB-B.

### 1. Servidor

Necesita Node.js 20.6 o superior.

```bash
cd servidor
cp .env.example .env    # y pon tus claves
npm run dev
```

La app de prueba queda en `http://localhost:8080/demo`. Los tests se pasan con `npm test`.

Para usarlo de verdad, súbelo a un hosting con HTTPS, define las variables de `.env.example` y apunta `DATA_DIR` a un disco persistente.

### 2. Placa

```bash
cd placa
cp include/secrets.example.h include/secrets.h    # dirección del servidor y claves
pio run -t upload
```

El programa se carga por el puerto **COM**. La placa comprueba el certificado del servidor, así que necesita una dirección `https://`.

### 3. Conectarlo

1. Puerto **USB** de la placa a la impresora, y puerto **COM** a un cargador.
2. Desde el móvil, entra en la red `Impresora-Tickets` y elige la wifi del local (solo 2,4 GHz).
3. Cuando la luz esté verde, manda un pedido desde `/demo`.

El ticket sale para papel de 80 mm. Para el de 58 mm:

```bash
curl -X POST -H "x-bridge-key: TU_BRIDGE_KEY" "https://tu-servidor.example.com/ancho?cols=32"
```

## Lo que más costó

- **La impresora no aparecía por USB.** La configuración USB de Arduino para ESP32 trae activado un filtro que, si no se define, corta la detección a medias y sin avisar. Se arregló con una función de una línea.
- **Los tickets tardaban 15 segundos.** El servidor no decía cuánto ocupaba la respuesta y la placa se quedaba esperando más datos. Bastó con añadir `Content-Length`.
- **Los pedidos no llegaban al momento.** En Node.js, el evento `close` de la petición salta en cuanto se termina de leer, no cuando se corta la conexión. Hay que escuchar el de la respuesta.

## Pendiente

- Copias separadas para cocina y barra.
- Avisar al móvil si la impresora lleva un rato desconectada.

## Sobre el desarrollo

Hecho por [Sergio](https://github.com/serwill123) con ayuda de IA (Claude): el código se escribió en gran parte con ella. El montaje, las pruebas con la placa y la puesta en marcha en el bar son mías.
