# Preparación de fotos del catálogo

No se subió ninguna imagen ni se modificó el catálogo remoto.

- 159 fotos originales verificadas por SHA-256, legibles y menores al límite de 5 MB.
- 151 fotos con asociación propuesta; 8 pendientes de revisión.
- 153 códigos de producto cubiertos por las propuestas.
- No se convirtieron ni comprimieron los originales.

## Archivos

- asociaciones.csv: foto, códigos propuestos, producto actual, foto existente, dimensiones y observaciones. Todas las filas siguen con aprobado_para_subir=NO.
- productos-sin-asociar.csv: productos sin una foto asociada por este trabajo; no significa que les falte una foto en producción.
- catalogo-actual.json: consulta de productos, sin clientes, ventas ni credenciales.
- manifest.json: manifiesto para preparar una futura carga.
- consultar-catalogo.cjs: actualiza únicamente la consulta local de productos. Solo realiza una petición GET; usa la configuración del proyecto sin copiar credenciales.
- preparar.py: regenera planillas y valida las fotos; no escribe en Supabase.

## Antes de la futura carga

1. Resolver las filas con estado revisar y revisar las asociaciones propuestas.
2. Confirmar qué hacer con fotos existentes y con códigos que comparten imagen.
3. Consultar nuevamente el catálogo para detectar cambios desde esta preparación.
4. Con autorización de carga, respaldar el estado vigente, subir imágenes con rutas nuevas por código y actualizar únicamente photoUrl y updatedAt de los productos elegidos, conservando el resto del estado.
5. Validar que las imágenes se abran desde el catálogo. Guardar URLs anteriores para poder revertir.

El catálogo guarda el estado completo en app_state / bicifer-remitos; no se debe reemplazar esa fila con la consulta parcial de productos de esta carpeta.
