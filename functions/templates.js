import { HttpsError } from 'firebase-functions/v2/https'
import { FieldValue } from 'firebase-admin/firestore'
import { PDFDocument } from 'pdf-lib'
import { checkLayout, checkPages, layoutKey, SLOT, validEmail } from './layout.js'

function checkProject(project, auth) {
  if (!project || project.portalManaged || !(project.ownerUid === auth.uid ||
      (Array.isArray(project.collaboratorEmails) && project.collaboratorEmails.includes(auth.email)))) {
    throw new HttpsError('permission-denied', 'Necesitás acceso interno a este proyecto de GB Sign.')
  }
}

// One permanent key per template and normalized recipient, even after a lost response.
export async function prepareCopies({ db, bucket, sha256, signatureRequestId, auth, projectId, templateId, data }) {
  const project = db.collection('projects').doc(projectId)
  const source = project.collection('documents').doc(templateId)
  checkProject((await project.get()).data(), auth)
  const snap = await source.get()
  const t = snap.data()
  if (t?.isTemplate !== true || t.portalManaged || t.signatureLocked || !Array.isArray(t.signerEmails) || t.signerEmails.length ||
      !Array.isArray(t.signatureFields) || typeof t.title !== 'string' || typeof t.fileName !== 'string' ||
      typeof t.storagePath !== 'string' || !t.storagePath.startsWith(source.path + '/') || t.sha256 !== data.sha256 ||
      t.contentType !== 'application/pdf' || layoutKey(t.signatureFields) !== data.layoutKey)
    throw new HttpsError('failed-precondition','La plantilla cambió o no está disponible. Volvé a abrirla.')
  if (!Array.isArray(data.recipients) || !data.recipients.length || data.recipients.length > 50)
    throw new HttpsError('invalid-argument','Indicá entre 1 y 50 destinatarios.')
  const emails = [...new Set(data.recipients.map(e => String(e).trim().toLowerCase()))]
  if (!emails.every(validEmail)) throw new HttpsError('invalid-argument','Revisá los correos antes de preparar el lote.')
  const [bytes] = await bucket.file(t.storagePath).download()
  if (sha256(bytes) !== t.sha256) throw new HttpsError('failed-precondition','La plantilla no coincide con el original.')
  try {
    const pdf = await PDFDocument.load(bytes)
    checkLayout(t.signatureFields, [SLOT], pdf.getPageCount())
    checkPages(pdf, t.signatureFields)
  } catch (e) { throw new HttpsError('invalid-argument', e.message) }

  async function copy(email) {
    const id = 'copy_' + sha256(JSON.stringify([projectId, templateId, email]))
    const target = project.collection('documents').doc(id)
    const req = db.collection('signatureRequests').doc(signatureRequestId(projectId, id, email))
    const storagePath = target.path + '/' + t.sha256 + '.pdf'
    // Immutable generation. A retry may find an upload left before a failed transaction.
    if (!(await target.get()).exists) {
      const file = bucket.file(storagePath)
      try {
        await file.save(bytes, { resumable: false, contentType: 'application/pdf', preconditionOpts: { ifGenerationMatch: 0 } })
      } catch (e) {
        if (Number(e.code) !== 412 || sha256((await file.download())[0]) !== t.sha256) throw e
      }
    }
    return db.runTransaction(async tx => {
      const [p, latest, doc, request] = await tx.getAll(project, source, target, req)
      checkProject(p.data(), auth)
      if (!latest.updateTime?.isEqual(snap.updateTime)) throw new HttpsError('aborted','La plantilla cambió. Revisá las copias antes de continuar.')
      if (doc.exists || request.exists) {
        if (doc.data()?.templateId === templateId && request.data()?.signerEmail === email && request.data()?.docId === id)
          return 'existing'
        throw new HttpsError('already-exists','Hay una solicitud incompleta. Revisala antes de continuar.')
      }
      const signatureFields = t.signatureFields.map(({id,kind='signature',label,x,y,w,h,page}) =>
        ({id,kind,label:kind==='signature'?'Firma':label,x,y,w,h,page,signerEmail:email}))
      const common = { title:t.title, fileName:t.fileName, contentType:t.contentType, sha256:t.sha256,
        storagePath, signatureFields, createdAt:FieldValue.serverTimestamp(), updatedAt:FieldValue.serverTimestamp() }
      tx.create(target, { ...common, templateId, size:bytes.length, signerEmails:[email], signatureStatus:[{email,status:'pending'}],
        uploadedByUid:auth.uid, uploadedByEmail:auth.email })
      tx.create(req, { ...common, projectId, projectName:p.data().name || '', projectClient:p.data().client || '',
        docId:id, signerEmail:email, allSignerEmails:[email], status:'pending', requestedByUid:auth.uid, requestedByEmail:auth.email })
      return 'created'
    })
  }
  const result = {created:[],existing:[],failed:[]}
  for (let i=0;i<emails.length;i+=4) {
    await Promise.all(emails.slice(i,i+4).map(async email => {
      try { result[await copy(email)].push(email) }
      catch (e) {
        if (e instanceof HttpsError) throw e
        result.failed.push(email)
      }
    }))
  }
  return result
}
