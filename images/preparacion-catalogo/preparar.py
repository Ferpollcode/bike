from pathlib import Path
from PIL import Image
import json,csv,hashlib,unicodedata
base=Path(__file__).parent;root=base.parent
catalog=json.loads((base/'catalogo-actual.json').read_text(encoding='utf-8'));products=catalog['products'];bycode={p['code']:p for p in products}
refs='''SEG002 SEG001 SEG004 SEG005 SEG007 SEG003 SEG009 ACC002 ACC003 ACC001 ACC005 ACC019 ACC007 ACC004 ACC009 ACC010 ACC011 ACC008 ACC013 ACC014 ACE001 ACC012 ACE004 ? ACE002 ACE008 ACE009 ACE010 ACE007 ALI001+ALI002 ALI003 ASI002 ACE012 ASI004 ASI006 ASI003 ASI008 ASI011 ASI007 CAR001 CAR002 CAR003 ASIENTO_SP CAR005 CAR006 CAR004 CUB001+CUB002 CUB003 CIN001 HER001 HER002 CUB004 HER004 HER005 HER006 HER003 HER008 HER009 HER007 HER011 HER012 HER013 IND004 IND025 IND001 IND006 IND007 ? IND009 IND010 IND008 IND012 IND013 IND014 IND011 IND016 IND017 IND015 IND019 INF001 INF002 IND018 INF008 INF009 INF006 LEN002 LEN005 LEN007 LEN001 LEN009 LEN010 ? LUZ001 LUZ002 LEN011 LUZ005 LUZ006 LUZ004 LUZ009 LUZ010 LUZ011 LUZ008 LUZ013 LUZ014 LUZ012 LUZ017 ? LUZ015 ? PAR001 PAR002 LUZ022 PAR005 ? ? PAR003 PU001 PU002 PED004 PU_CONFORT PU004 PU005 PU003 PU008 PU007 PU006 PU010 PU_DOBLE PU009 REP004 REP002 REP001 REP009 REP007 REP011 REP012 REP010 REP015 REP016 REP013 REP039 REP022 REP019 REP024 ? REP023 REP028 REP030 REP036 REP029 REP033 SEG008 REP032 REP038 REP037 LUZ030 REP0035 IND005 FRE0022'''.split()
original=list(csv.DictReader((root/'_revision/renombrado.csv').open(encoding='utf-8-sig')))
assert len(refs)==len(original),(len(refs),len(original))
notes={144:'Pernos pastilla sin coincidencia inequ?voca en el cat?logo.',23:'Captura: 100ml. Catálogo: gotero 110CC (ACE006). Confirmar presentación.',46:'La captura indica ambas medidas: misma imagen para dos productos.',29:'La captura incluye gel con y sin cafeína: misma imagen para ambos.',67:'Guante Fox eco sin coincidencia inequívoca. GUANTES FOX tiene otra foto.',91:'Lentes de niño sin coincidencia inequívoca.',106:'Foto con varias pilas. Revisar LUZ018 a LUZ021 y LUZ024/LUZ026 según modelo.',108:'PILA AAA x4 duplicada: LUZ023 y LUZ025. Elegir código o confirmar ambos.',113:'Dos fotos con el mismo título. Confirmar PED001 frente a otros modelos de pedal.',114:'Dos fotos con el mismo título. Confirmar PED001 frente a otros modelos de pedal.'}
rows=[];used=set()
for i,(ref,orig) in enumerate(zip(refs,original)):
 codes=[]
 for code in ref.split('+'):
  if code=='?':continue
  if code=='ASIENTO_SP':code='ASIENTO SP'
  elif code.startswith('PU'):
   if code=='PU_CONFORT':code=next(p['code'] for p in products if 'CONFORT' in p['description'])
   elif code=='PU_DOBLE':code=next(p['code'] for p in products if 'DOBLE ARO' in p['description'])
   else:code=next(p['code'] for p in products if p['code'].startswith('PU') and p['code'].endswith(code[2:]))
  assert code in bycode,code
  codes.append(code)
 p=root/orig['nuevo'];im=Image.open(p);im.verify()
 with Image.open(p) as im:w,h=im.size
 digest=hashlib.sha256(p.read_bytes()).hexdigest();assert digest==orig['sha256']
 used.update(codes)
 rows.append({'archivo':p.name,'codigos_propuestos':' | '.join(codes),'productos_catalogo':' | '.join(bycode[c]['description'] for c in codes),'estado':'asociado' if codes else 'revisar','foto_actual':' | '.join(bycode[c]['photoUrl'] for c in codes if bycode[c]['photoUrl']),'bytes':p.stat().st_size,'ancho':w,'alto':h,'sha256':digest,'observaciones':notes.get(i,''),'aprobado_para_subir':'NO'})
assert all(r['bytes']<=5*1024*1024 for r in rows)
for name,items,fields in [('asociaciones.csv',rows,list(rows[0])),('productos-sin-asociar.csv',[p for p in products if p['code'] not in used],['code','description','category','active','photoUrl'])]:
 with (base/name).open('w',encoding='utf-8-sig',newline='') as f:
  writer=csv.DictWriter(f,fieldnames=fields);writer.writeheader();writer.writerows(items)
(base/'manifest.json').write_text(json.dumps({'estado':'preparacion_sin_subida','consultado':catalog['consultado'],'bucket':'product-photos','campo':'photoUrl','fotos':rows},ensure_ascii=False,indent=2),encoding='utf-8')
matched=sum(r['estado']=='asociado' for r in rows)
(base/'LEEME.md').write_text(f'''# Preparación de fotos del catálogo

No se subió ninguna imagen ni se modificó el catálogo remoto.

- {len(rows)} fotos originales verificadas por SHA-256, legibles y menores al límite de 5 MB.
- {matched} fotos con asociación propuesta; {len(rows)-matched} pendientes de revisión.
- {len(used)} códigos de producto cubiertos por las propuestas.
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
''',encoding='utf-8')
print(f'Fotos: {len(rows)}; asociadas: {matched}; revisar: {len(rows)-matched}; códigos cubiertos: {len(used)}; fotos actuales en asociaciones: {sum(bool(r["foto_actual"]) for r in rows)}')
