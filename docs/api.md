# API de pedidos

Para mandar pedidos a la impresora desde otra web. Las llamadas se hacen **desde el servidor de la web**, nunca desde el navegador: ahí cualquiera vería la clave.

Todas llevan la cabecera `Authorization: Bearer TU_API_KEY`.

## Mandar un pedido

```http
POST /api/v1/pedidos
Content-Type: application/json

{
  "numero": "1042",
  "mesa": "5",
  "platos": [
    { "nombre": "Hamburguesa", "cantidad": 2, "precio": 9.50, "notas": "sin cebolla" }
  ],
  "total": 19.00
}
```

| Campo | Obligatorio | Qué es |
|---|---|---|
| `numero` | Sí | Identificador único del pedido (máx. 20 letras). Repetido, no se imprime otra vez. |
| `platos` | Sí | Hasta 50. Cada uno con `nombre` (máx. 40) y `cantidad` (1 a 99); `precio` por unidad y `notas` (máx. 120) son opcionales. |
| `mesa` | No | Número de mesa o `"para llevar"`. Sale en grande. |
| `total` | No | Total en euros. |

Los pedidos impresos se borran a los 3 días. Desde entonces, ese número se podría volver a imprimir.

## Respuestas

| Código | Qué significa | Qué hacer |
|---|---|---|
| 200 | Recibido y guardado. `duplicado: true` si ya estaba. | Nada más |
| 400 | Falta un dato o no es válido; el mensaje dice cuál | Corregirlo |
| 401 | Clave incorrecta | Revisar la clave |
| 429, 503, otro 5xx o sin respuesta | Más de 60 pedidos por minuto, cola llena o servidor caído | Reintentar con el mismo `numero` |

Un 200 significa que el pedido está guardado, no que ya haya salido en papel. Para eso está la consulta de estado.

## Consultas

```http
GET /api/v1/pedidos/1042
{ "numero": "1042", "estado": "impreso" }

GET /api/v1/impresora
{ "conectada": true, "papel": true, "lista": true, "en_cola": 0 }
```

`estado` puede ser `pendiente`, `impreso` o `error` (cinco intentos fallidos).
