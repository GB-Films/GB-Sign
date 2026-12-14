# GB Sign

## Preparar documentos con campos y varias firmas

En un proyecto nativo de GB Sign abrí **Nuevo documento** y elegí un PDF sin contraseña. Para aplicar recuadros usá páginas sin giro ni recorte.

- **Un documento compartido** permite marcar varias firmas para una misma persona y asignar otros campos a distintos firmantes. Los firmantes ven el mismo contrato final y sus datos. Si dejás los correos vacíos, se guarda el PDF sin pedir firmas.
- **Plantilla para copias privadas** guarda el PDF en blanco con las ubicaciones. Usá **Crear copias**, verificá los destinatarios y confirmá. Cada destinatario tiene un documento con una solicitud propia. El equipo interno conserva el acceso del proyecto. La plantilla se puede reutilizar con otros correos.

En el editor elegí quién completa el campo y su tipo. Pulsá **Colocar campo** y arrastrá en la página. Se puede repetir el DNI y colocar varias firmas por página. Los datos son obligatorios, de una línea y hasta 120 caracteres. Si un valor no entra, ajustá el texto o solicitá una copia con más espacio. Cada firmante toca sus recuadros, completa sus datos y revisa la vista previa antes de confirmar. Una sola acción estampa su firma en todas las ubicaciones revisadas. La evidencia conserva los campos y el hash de revisión. Las firmas anteriores conservan su alcance original.

El lote admite hasta 50 correos por vez. Se conserva una copia por plantilla y correo normalizado. Si se corta la operación, usá la misma plantilla y lista. Las solicitudes aparecen en GB Sign y se pueden compartir sus enlaces individuales. El proceso no envía correos. Para otra contratación de la misma persona usá una nueva plantilla.

En **Mi proveedor** de GOAT las solicitudes complejas abren GB Sign en otra pestaña con la cuenta asignada. Al regresar usá **Volver y actualizar Documentos**. Los contratos preparados directamente en GOAT, los recibos y las declaraciones mantienen su flujo simple.

### Verificación local con datos ficticios

Usar Node 22 actualizado y Java 21. Después de instalar dependencias en la raíz y en functions, ejecutar

```sh
npm test --prefix functions
node tests/signing.ui.mjs
firebase emulators:exec --project demo-gb-sign-access --only firestore,storage "node tests/signatureAccess.emulator.mjs && node tests/templates.emulator.mjs"
npm run build
```

La activación requiere coordinar las reglas que reservan las copias privadas, las funciones de GB Sign y las dos interfaces. El preparador de lotes valida la pertenencia al proyecto, lee la plantilla una vez por invocación y crea las solicitudes por transacción individual. Un fallo después de subir una copia y antes de guardar su solicitud puede dejar un archivo privado sin asignar. El reintento verifica el hash y completa la operación. El PDF original no se reemplaza.

La integración de esta rama con el portal de proveedores GOAT y las declaraciones administradas por servidor, con acceso exclusivamente por Google, se describe en [docs/goat-provider-portal.md](docs/goat-provider-portal.md). Su activación requiere configuración coordinada de ambos backends.

App web de firma electrónica para **GB Films / Gran Berta**, publicada en **GitHub Pages** y usando **Firebase** como backend.

Repositorio:

```txt
https://github.com/GB-Films/GB-Sign
```

URL pública:

```txt
https://gb-films.github.io/GB-Sign/
```

## Firebase configurado

Proyecto Firebase:

```txt
gb-sign-e1776
```

Bucket Storage:

```txt
gs://gb-sign-e1776.firebasestorage.app
```

Variables cargadas:

```env
VITE_FIREBASE_API_KEY=AIzaSyArlGUrcJjYQn1MXfamb1BDWJy-n_-W6aU
VITE_FIREBASE_AUTH_DOMAIN=gb-sign-e1776.firebaseapp.com
VITE_FIREBASE_PROJECT_ID=gb-sign-e1776
VITE_FIREBASE_STORAGE_BUCKET=gb-sign-e1776.firebasestorage.app
VITE_FIREBASE_MESSAGING_SENDER_ID=954032772128
VITE_FIREBASE_APP_ID=1:954032772128:web:040343030879c447329845
VITE_APP_BASE=/GB-Sign/
```

## Roles corregidos

La app separa tres perfiles:

### Administrador interno

Puede:

- Crear proyectos.
- Ver los proyectos propios.
- Cargar documentos.
- Solicitar firmas.
- Agregar colaboradores internos.
- Descargar documentos y evidencias.

Para que un usuario sea administrador hay que crear manualmente este documento en Firestore:

```txt
admins/{UID_DEL_USUARIO}
```

Ejemplo de datos del documento:

```json
{
  "email": "tu-mail@gmail.com",
  "role": "admin",
  "createdAt": "manual"
}
```

El UID aparece dentro de la app cuando el usuario entra sin permisos internos.

### Colaborador interno

Se agrega desde **Configuración** dentro de un proyecto, en la sección **Colaboradores internos**.

Puede:

- Ver ese proyecto.
- Cargar documentos.
- Descargar documentos.
- Solicitar firmas dentro de ese proyecto.

No puede crear proyectos nuevos, salvo que también sea administrador.

### Firmante externo

Se carga únicamente en el campo **Mails de Google de firmantes externos** al subir un documento.

Puede:

- Entrar con Google.
- Ver solo los documentos asociados exactamente a su email.
- Abrir el archivo asignado.
- Firmar electrónicamente.

No puede:

- Crear proyectos.
- Ver proyectos internos.
- Subir documentos.
- Ver documentos de otros firmantes.
- Ver carpetas de trabajo.

## Primer setup obligatorio

Después de loguearte por primera vez con tu cuenta interna:

1. Entrá a la app.
2. Copiá tu UID desde el cartel de acceso limitado.
3. En Firebase Console abrí:

```txt
Firestore Database > Data
```

4. Creá la colección:

```txt
admins
```

5. Creá un documento cuyo ID sea tu UID.
6. Cargá algo así:

```json
{
  "email": "tu-mail@gmail.com",
  "role": "admin"
}
```

7. Recargá la app con `Ctrl + F5`.

A partir de ahí vas a poder crear proyectos.

## Qué hace

- Login con Google mediante Firebase Authentication.
- Carpetas de proyectos.
- Colaboradores internos por email de Google, dentro del panel **Configuración** del proyecto.
- Carga de documentos en Firebase Storage.
- Solicitud de firma a firmantes externos por mail de Google.
- Panel de documentos asignados para cada firmante.
- Recuadros de firma configurables por el administrador sobre el documento.
- Firma con mouse/touch o firma cursiva generada con el nombre del firmante.
- Firma electrónica con evidencia técnica.
- Registro de UID, email, nombre, fecha, user agent, texto de aceptación, hash SHA-256, campo de firma, coordenadas del campo y trazo/nombre aplicado.
- Descarga/verificación de evidencia en JSON.

> Importante: esto implementa firma electrónica con evidencia técnica. No reemplaza una firma digital certificada con certificado emitido por autoridad certificante.


## Firma visual y formalidad

La firma no se guarda como un botón genérico. El administrador debe asignar un campo de firma para cada firmante. Para marcarlo, elegí el firmante y arrastrá sobre la vista previa del documento; la app coloca una capa transparente por encima del PDF/imagen para que el recuadro se pueda dibujar sin que el visor del navegador capture el mouse. Cada campo queda registrado con:

- Email del firmante.
- Página declarada.
- Coordenadas relativas `x`, `y`, `w`, `h`.
- Identificador del campo.

Cuando el firmante entra, debe presionar su campo asignado y elegir una de dos opciones:

- Dibujar la firma con mouse o touch.
- Usar una firma cursiva generada con su nombre.

La evidencia guardada incluye el campo usado, el trazo o nombre aplicado, consentimiento electrónico, UID de Firebase Auth, email autenticado por Google, hash SHA-256 del documento, user agent y fecha de firma.

## Stack

- React + Vite
- Firebase Auth
- Cloud Firestore
- Firebase Storage
- GitHub Pages con GitHub Actions

## Instalación local

Desde la carpeta del repo:

```bash
npm install
npm run dev
```

Abrir la URL local que muestre Vite, normalmente:

```txt
http://localhost:5173
```

## Deploy en GitHub Pages

1. Subir los archivos a `GB-Films/GB-Sign`.
2. Entrar en GitHub:

```txt
Settings > Pages
```

3. En **Build and deployment**, elegir:

```txt
Source: GitHub Actions
```

4. Hacer push a `main`.
5. Esperar que termine el workflow **Deploy to GitHub Pages**.

La app queda publicada en:

```txt
https://gb-films.github.io/GB-Sign/
```

## Reglas Firebase

Ya están incluidas:

```txt
firestore.rules
storage.rules
firebase.json
.firebaserc
```

Para subirlas desde terminal:

```bash
npm install -g firebase-tools
firebase login
firebase deploy --only firestore:rules,storage
```

También podés pegarlas manualmente desde la consola:

- `firestore.rules` en Firestore Database > Rules.
- `storage.rules` en Storage > Rules.

## Dominios autorizados necesarios

En Firebase:

```txt
Authentication > Settings > Authorized domains
```

Verificar que estén:

```txt
localhost
gb-films.github.io
```

No agregar `/GB-Sign/`, porque Firebase pide dominio, no ruta.

## Modelo de datos

```txt
admins/{uid}
users/{uid}
projects/{projectId}
projects/{projectId}/members/{memberId}
projects/{projectId}/documents/{docId}
projects/{projectId}/documents/{docId}/signatures/{uid}
signatureRequests/{projectId_docId_emailKey}
Campo nuevo: documents/{docId}.signatureFields[]
Storage: projects/{projectId}/documents/{docId}/{fileName}
```

`signatureRequests` es la colección que alimenta el panel de firmantes externos. Esto evita que un firmante tenga que ver el proyecto completo.

## Flujo de uso

1. Un administrador interno crea el proyecto.
2. Agrega colaboradores internos si hace falta.
3. Carga un documento.
4. Escribe los emails de Google de los firmantes externos.
5. Marca un recuadro de firma para cada firmante sobre el documento.
6. La app sube el archivo a Firebase Storage.
7. La app calcula el hash SHA-256 localmente.
8. La app crea una solicitud individual en `signatureRequests` para cada firmante, incluyendo el campo de firma asignado.
9. El firmante entra con Google usando exactamente ese email.
10. Ve el documento en **Documentos para firmar**.
11. Abre el documento, presiona su recuadro de firma, dibuja la firma o usa el nombre cursivo y acepta el consentimiento.
12. La app guarda evidencia en Firestore.
13. Desde el documento se puede descargar el JSON de evidencia.

## Limitaciones importantes

- GitHub Pages no ejecuta backend. Por eso el sistema depende del frontend y de las reglas Firebase.
- No hay envío automático de emails. Por ahora la solicitud queda visible cuando el firmante entra con su Google.
- La IP pública del firmante no se registra porque desde frontend puro no es confiable.
- Para hacerlo más fuerte legal/técnicamente, conviene sumar Cloud Functions para sellado de tiempo, IP confiable, envío automático de emails y certificado PDF.

## Próximas mejoras recomendadas

- Link directo de firma por documento.
- Cloud Function para invitaciones por email.
- Cloud Function para resolver colaboradores por email a UID.
- Sellado de tiempo desde servidor.
- Certificado PDF automático con evidencia.
- Estampado real de la firma sobre una copia PDF final desde Cloud Functions.
- App Check para reducir abuso desde dominios no autorizados.
- Panel de auditoría por proyecto.


### Firma visual y DNI

El administrador puede navegar el PDF o imagen, elegir un firmante y activar **Colocar recuadro** para marcar la zona exacta de firma. La app vuelve automáticamente al modo navegación al terminar de dibujar el campo.

El firmante debe abrir el documento, seleccionar su recuadro asignado, completar y confirmar su DNI, elegir firma dibujada o cursiva por nombre y aceptar el consentimiento de firma electrónica. La evidencia guarda DNI confirmado, identidad Google, hash SHA-256, campo visual, coordenadas relativas, tipo de firma y fecha.


## Configurar CORS para vista previa PDF

La vista previa PDF usa PDF.js y necesita leer el archivo desde Firebase Storage desde el dominio de GitHub Pages. Configurá CORS una vez con Google Cloud CLI:

```powershell
gcloud auth login
gcloud config set project gb-sign-e1776
gcloud storage buckets update gs://gb-sign-e1776.firebasestorage.app --cors-file=cors.json
```

Alternativa con `gsutil`:

```powershell
gsutil cors set cors.json gs://gb-sign-e1776.firebasestorage.app
```

Verificar configuración:

```powershell
gcloud storage buckets describe gs://gb-sign-e1776.firebasestorage.app --format="default(cors_config)"
```

## Descarga de PDF firmado y certificado de evidencia

La app incluye dos descargas desde el panel del documento:

- **PDF firmado**: toma el PDF original, estampa las firmas visuales en los recuadros definidos por el administrador y agrega al final páginas de certificado de evidencia.
- **Certificado PDF**: genera un PDF independiente con el resumen de evidencia de firma electrónica.
- **JSON**: conserva la evidencia cruda para auditoría o respaldo técnico.

El certificado incluye:

- Proyecto y documento.
- Archivo original y hash SHA-256.
- Fecha de generación del certificado.
- Firmantes registrados.
- Email autenticado por Google.
- UID Firebase.
- DNI declarado y confirmado.
- Fecha y hora de firma guardada por Firestore.
- Tipo de firma: dibujada o cursiva generada.
- Representación visual de la firma.
- Campo visual firmado.
- User agent.
- Texto de consentimiento aceptado.

Esto sigue siendo **firma electrónica con evidencia técnica**, no firma digital certificada por autoridad certificante. El objetivo es conservar el mejor respaldo posible dentro de una app web serverless: identidad autenticada, intención de firma, consentimiento, hash del documento y trazabilidad.

### Dependencia nueva

Se agregó `pdf-lib` para modificar PDFs desde el navegador.

Si actualizás el repo local, corré:

```powershell
npm install
```

Luego pusheá también el `package-lock.json` si cambió:

```powershell
git add package.json package-lock.json
git commit -m "Add signed PDF and evidence certificate generation"
git push origin main
```

No requiere cambiar reglas de Firebase, porque la generación del PDF firmado y del certificado se hace del lado del navegador con los datos ya permitidos por las reglas existentes.

## Firma con respaldo de servidor (Cloud Functions)

Esta versión suma dos funciones backend:

- `signDocument`: la llama el firmante al confirmar la firma. La función verifica `request.auth`, email Google, UID, solicitud de firma, campo de firma asignado, DNI, hash del documento y que no exista una firma previa. Luego registra la evidencia con hora de servidor, genera el PDF firmado y genera el certificado de evidencia.
- `generateDocumentArtifacts`: permite regenerar desde backend el PDF firmado y el certificado de evidencia para un documento ya firmado.

Los firmantes ya no pueden escribir directamente en `projects/{projectId}/documents/{docId}/signatures/{uid}` desde el navegador. Las reglas lo bloquean y las firmas se crean solo con Firebase Admin SDK desde Cloud Functions.

### Deploy de backend Firebase

El proyecto debe estar en plan Blaze para desplegar Cloud Functions.

```powershell
firebase login --reauth
firebase deploy --project gb-sign-e1776 --only firestore:rules,storage,functions
```

Solo funciones:

```powershell
firebase deploy --project gb-sign-e1776 --only functions
```

Solo reglas:

```powershell
firebase deploy --project gb-sign-e1776 --only firestore:rules,storage
```

### Archivos generados por servidor

Los PDFs finales se guardan en Storage:

```text
projects/{projectId}/artifacts/{docId}/{documento}-firmado-gb-sign.pdf
projects/{projectId}/artifacts/{docId}/{documento}-certificado-evidencia-gb-sign.pdf
```

Firestore guarda las rutas y hashes en:

```text
projects/{projectId}/documents/{docId}.serverArtifacts
```

Campos principales:

```json
{
  "signedPdfPath": "...",
  "certificatePdfPath": "...",
  "originalSha256": "...",
  "signedPdfSha256": "...",
  "certificateSha256": "...",
  "generatedAt": "server timestamp",
  "generatedByEmail": "...",
  "generator": "Cloud Functions / pdf-lib",
  "evidenceVersion": "server-v1"
}
```


## Cambio: estado visible para firmantes y descargas

Los firmantes externos ahora pueden abrir un documento asignado y ver el estado de todos los firmantes: quién ya firmó y quién sigue pendiente. Cuando el usuario ya firmó, la pantalla de firmante muestra botones para descargar el PDF firmado generado en servidor y el certificado PDF de evidencia.

El botón manual **Activar firmantes** fue removido del flujo principal porque ya no debería usarse normalmente: las solicitudes se crean automáticamente al cargar el documento y se actualizan al guardar campos de firma.

## Cambios de mantenimiento incorporados

- El PDF firmado por servidor ahora adapta el contenido de firma al tamaño del recuadro. Si el recuadro es chico, solo estampa la firma visual dentro del área; DNI, email, fecha/hora y demás datos quedan completos en el certificado de evidencia para evitar textos fuera del campo.
- El firmante debe presionar el recuadro naranja dentro del documento antes de poder confirmar la firma. Esto refuerza la intención explícita de firmar ese campo.
- Los administradores pueden borrar documentos y proyectos desde la interfaz. El borrado se ejecuta por Cloud Functions para eliminar Firestore, solicitudes, firmas y archivos de Storage asociados.

### Deploy necesario para estos cambios

```powershell
firebase.cmd deploy --project gb-sign-e1776 --only functions
```

Si aparecen errores CORS/INTERNAL para las nuevas funciones de borrado, habilitar invocación en Cloud Run desde Cloud Shell:

```bash
gcloud run services update deletedocument --region=us-central1 --no-invoker-iam-check
gcloud run services update deleteproject --region=us-central1 --no-invoker-iam-check
gcloud run services update signdocument --region=us-central1 --no-invoker-iam-check
gcloud run services update generatedocumentartifacts --region=us-central1 --no-invoker-iam-check
```
