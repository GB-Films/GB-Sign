import { checkPages, checkLayout, extended, isStamp, layoutKey, reviewFields, printable } from './layout.js';
import { prepareCopies } from './templates.js';
import { signingConsent, signingIdentityProvider } from './signingPolicy.js';
import { goatSessionHandler } from './goatPortalSession.js';
import { initializeApp } from 'firebase-admin/app';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';
import { getStorage } from 'firebase-admin/storage';
import { onCall, HttpsError } from 'firebase-functions/v2/https';
import { setGlobalOptions } from 'firebase-functions/v2';
import {defineString} from 'firebase-functions/params';
import { createHash, randomUUID } from 'node:crypto';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';

initializeApp();
setGlobalOptions({ region: 'us-central1', maxInstances: 10 });

const db = getFirestore();
const bucketName = process.env.FIREBASE_STORAGE_BUCKET || 'gb-sign-e1776.firebasestorage.app';
const bucket = getStorage().bucket(bucketName);

const MIN_SIGNATURE_BOX_W_PT = 170;
const MIN_SIGNATURE_BOX_H_PT = 62;
const MAX_SIGNATURE_BOX_W_PT = 280;
const MAX_SIGNATURE_BOX_H_PT = 92;

const goatSessionServiceAccount=defineString('SIGN_GOAT_BRIDGE_SERVICE_ACCOUNT',{default:'sign-goat-bridge@gb-sign-e1776.iam.gserviceaccount.com'});
export const exchangeGoatSession = onCall({ timeoutSeconds: 30, maxInstances: 3, serviceAccount:goatSessionServiceAccount }, goatSessionHandler);


export const prepareTemplateCopies = onCall({ timeoutSeconds: 300, memory: '1GiB' }, request => {
  const auth = requireAuth(request);
  const data = request.data || {};
  return prepareCopies({ db, bucket, sha256, signatureRequestId, auth, data,
    projectId: cleanId(data.projectId,'projectId'), templateId: cleanId(data.templateId,'templateId') });
});

export const signDocument = onCall({ timeoutSeconds: 120, memory: '1GiB' }, async (request) => {
  const auth = requireAuth(request);
  const data = request.data || {};
  const projectId = cleanId(data.projectId, 'projectId');
  const docId = cleanId(data.docId, 'docId');
  const requestId = String(data.requestId || signatureRequestId(projectId, docId, auth.email));
  const fieldId = String(data.fieldId || '');
  const signatureType = String(data.signatureType || '');
  const dni = normalizeDni(data.dni);
  const typedName = String(data.typedName || '').trim().slice(0, 120);
  const signatureImage = String(data.signatureImage || '');
  const acceptedText = signingConsent(data.acceptedText, auth.provider);
  const clientEvidence = sanitizeClientEvidence(data.clientEvidence || {});

  if (!dni || dni.length < 6) throw new HttpsError('invalid-argument', 'El DNI debe tener entre 6 y 12 números.');
  if (!['drawn', 'typed'].includes(signatureType)) throw new HttpsError('invalid-argument', 'Tipo de firma inválido.');
  if (signatureType === 'typed' && !typedName) throw new HttpsError('invalid-argument', 'Falta el nombre para la firma cursiva.');
  if (signatureType === 'drawn' && !isPngDataUrl(signatureImage)) throw new HttpsError('invalid-argument', 'Falta una firma dibujada válida en PNG.');

  const projectRef = db.collection('projects').doc(projectId);
  const docRef = projectRef.collection('documents').doc(docId);
  const requestRef = db.collection('signatureRequests').doc(requestId);
  const signatureRef = docRef.collection('signatures').doc(auth.uid);
  const originalSnap=await docRef.get();
  if(!originalSnap.exists) throw new HttpsError('not-found','Documento inexistente.');
  const original=originalSnap.data();
  if(!(original.signerEmails||[]).map(normalizeEmail).includes(auth.email)) throw new HttpsError('permission-denied','No estás asignado al documento.');
  if(typeof original.storagePath!=='string'||!original.storagePath.startsWith(`projects/${projectId}/documents/${docId}/`))throw new HttpsError('failed-precondition','El original no pertenece a este documento.');
  const [originalBytes]=await bucket.file(original.storagePath).download();
  if(!original.sha256 || sha256(originalBytes)!==original.sha256) throw new HttpsError('failed-precondition','El original cambió. No se registra la firma.');
  let pdf;
  try { pdf = await PDFDocument.load(originalBytes, {ignoreEncryption:false}); }
  catch { throw new HttpsError('failed-precondition','Para firmar necesitamos el original en PDF, sin contraseña.'); }
  const layout = original.signatureFields || [];
  const own = layout.filter(f => normalizeEmail(f.signerEmail) === auth.email);
  let reviewed = {};
  if (data.layoutKey !== undefined && data.layoutKey !== layoutKey(own))
    throw new HttpsError('failed-precondition','Cambiaron tus campos. Volvé a revisar el documento.');
  if (extended(own)) {
    try {
      checkLayout(layout, original.signerEmails, pdf.getPageCount());
      checkPages(pdf, layout);
      if (data.documentSha256 !== original.sha256 || !/^\d{6,12}$/.test(data.dni) || !printable(typedName))
        throw Error('Revisá el original, el nombre y el DNI.');
      reviewed = reviewFields(own, data, dni);
      const fonts = await loadPdfFonts(pdf);
      drawCompletedFields(pdf, fonts, reviewed.completedFields);
      if (signatureType === 'drawn') await pdf.embedPng(dataUrlToBuffer(signatureImage));
    } catch (err) { throw new HttpsError('invalid-argument', err.message); }
  }
  const signedAt = new Date();

  await db.runTransaction(async (tx) => {
    const [projectSnap, docSnap, reqSnap, signatureSnap] = await Promise.all([
      tx.get(projectRef),
      tx.get(docRef),
      tx.get(requestRef),
      tx.get(signatureRef),
    ]);

    if (!projectSnap.exists) throw new HttpsError('not-found', 'El proyecto no existe.');
    if (!docSnap.exists) throw new HttpsError('not-found', 'El documento no existe.');
    if (!reqSnap.exists) throw new HttpsError('permission-denied', 'No existe una solicitud de firma para este usuario.');
    if (signatureSnap.exists) throw new HttpsError('already-exists', 'Este usuario ya firmó este documento.');

    const docu = { id: docSnap.id, ...docSnap.data() };
    const req = reqSnap.data() || {};
    if(docu.sha256!==original.sha256 || docu.storagePath!==original.storagePath) throw new HttpsError('failed-precondition','La versión cambió mientras firmabas.');
    if(['revoked','replaced','cancelled'].includes(docu.status)) throw new HttpsError('failed-precondition','Documento sin vigencia.');
    if((docu.portalManaged && !data.documentSha256) || (data.documentSha256 && data.documentSha256!==docu.sha256)) throw new HttpsError('failed-precondition','Firmaste otra versión.');
    const signerEmails = (docu.signerEmails || []).map(normalizeEmail);
    if (!signerEmails.includes(auth.email)) throw new HttpsError('permission-denied', 'Tu email autenticado no está asignado como firmante.');
    if (normalizeEmail(req.signerEmail || '') !== auth.email || req.projectId !== projectId || req.docId !== docId) {
      throw new HttpsError('permission-denied', 'La solicitud de firma no corresponde a este documento o firmante.');
    }
    if (docu.isTemplate || layoutKey(docu.signatureFields || []) !== layoutKey(layout) ||
        (extended(own) && (layoutKey(req.signatureFields || []) !== layoutKey(own) || req.sha256 !== docu.sha256 ||
          req.storagePath !== docu.storagePath || requestId !== signatureRequestId(projectId, docId, auth.email))))
      throw new HttpsError('failed-precondition','La solicitud cambió. Volvé a revisar el documento.');
    if (req.status === 'signed' || (docu.signatureStatus || []).some(s => s.email === auth.email && s.status === 'signed')) throw new HttpsError('already-exists', 'Esta solicitud ya tiene una firma.');

    const field = (docu.signatureFields || []).find((f) => String(f.id || '') === fieldId && normalizeEmail(f.signerEmail || '') === auth.email);
    if (!field || !isStamp(field)) throw new HttpsError('permission-denied', 'El campo de firma no corresponde a este firmante.');

    const existingPublicStatus = Array.isArray(docu.signatureStatus) ? docu.signatureStatus : [];
    const byEmail = new Map(existingPublicStatus.map((item) => [normalizeEmail(item.email || item.signerEmail || ''), item]));
    const publicSignatureStatus = signerEmails.map((email) => {
      const previous = byEmail.get(email) || {};
      if (email === auth.email) {
        return {
          email,
          status: 'signed',
          displayName: auth.name || '',
          signedAtIso: signedAt.toISOString(),
          signedByUid: auth.uid,
        };
      }
      return {
        email,
        status: previous.status === 'signed' ? 'signed' : 'pending',
        displayName: previous.displayName || previous.signedByName || '',
        signedAtIso: previous.signedAtIso || '',
        signedByUid: previous.signedByUid || '',
      };
    });

    const signaturePayload = {
      uid: auth.uid,
      email: auth.email,
      displayName: auth.name || '',
      dni,
      dniEntered: String(data.dniEntered || data.dni || '').slice(0, 30),
      dniConfirmed: true,
      identityStatement: `El firmante declaró y confirmó DNI ${dni} al momento de firmar.`,
      documentSha256: docu.sha256 || '',
      fieldId,
      signatureField: field,
      ...reviewed,
      ...(extended(own) ? { reviewSha256:sha256(JSON.stringify([docu.sha256,layoutKey(own),reviewed.completedFields.map(f=>f.value)])) } : {}),
      signatureType,
      signatureImage: signatureType === 'drawn' ? signatureImage : '',
      typedName: signatureType === 'typed' ? typedName : '',
      renderedSignature: signatureType === 'typed' ? typedName : signatureImage,
      consentElectronicSignature: true,
      intentAction: extended(own) ? 'Confirmó los datos y la aplicación de su firma en los ' + reviewed.signatureFields.length + ' recuadros revisados.' : 'El firmante abrió el documento, presionó su campo de firma asignado, declaró su DNI, aceptó el consentimiento y confirmó la firma electrónica.',
      acceptedText,
      authProvider: auth.provider,
      authUid: auth.uid,
      goatActorUid: request.auth.token.goatPortal === true ? request.auth.token.goatUid : null,
      authEmailVerified: Boolean(request.auth?.token?.email_verified),
      serverVerified: true,
      serverFunction: 'signDocument',
      clientEvidence,
      userAgent: clientEvidence.userAgent || '',
      ipAddress: getIp(request),
      signedAt: FieldValue.serverTimestamp(),
      signedAtIso: signedAt.toISOString(),
      createdAt: FieldValue.serverTimestamp(),
    };

    tx.create(signatureRef, signaturePayload);
    tx.update(docRef,{signatureLocked:true});
    tx.set(requestRef, {
      status: 'signed',
      signedAt: FieldValue.serverTimestamp(),
      signedAtIso: signedAt.toISOString(),
      signedByUid: auth.uid,
      signedByEmail: auth.email,
      signedByName: auth.name || '',
      updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true });
    tx.update(docRef, {
      lastSignatureAt: FieldValue.serverTimestamp(),
      signatureStatus: publicSignatureStatus,
      updatedAt: FieldValue.serverTimestamp(),
      evidenceVersion: 'server-v1',
    });
  });

  const artifacts = await generateArtifacts(projectId, docId, {
    generatedByUid: auth.uid,
    generatedByEmail: auth.email,
    reason: 'signDocument',
  });

  return { ok: true, ...artifacts };
});

export const generateDocumentArtifacts = onCall({ timeoutSeconds: 120, memory: '1GiB' }, async (request) => {
  const auth = requireAuth(request);
  const data = request.data || {};
  const projectId = cleanId(data.projectId, 'projectId');
  const docId = cleanId(data.docId, 'docId');
  await assertCanGenerate(auth, projectId, docId);
  const artifacts = await generateArtifacts(projectId, docId, {
    generatedByUid: auth.uid,
    generatedByEmail: auth.email,
    reason: 'manualGenerateDocumentArtifacts',
  });
  return { ok: true, ...artifacts };
});

async function assertCanGenerate(auth, projectId, docId) {
  const [adminSnap, projectSnap, docSnap] = await Promise.all([
    db.collection('admins').doc(auth.uid).get(),
    db.collection('projects').doc(projectId).get(),
    db.collection('projects').doc(projectId).collection('documents').doc(docId).get(),
  ]);
  if (!projectSnap.exists || !docSnap.exists) throw new HttpsError('not-found', 'Proyecto o documento inexistente.');
  const project = projectSnap.data() || {};
  const docu = docSnap.data() || {};
  const collaboratorEmails = (project.collaboratorEmails || []).map(normalizeEmail);
  const signerEmails = (docu.signerEmails || []).map(normalizeEmail);
  const allowed = adminSnap.exists || project.ownerUid === auth.uid || collaboratorEmails.includes(auth.email) || signerEmails.includes(auth.email);
  if (!allowed) throw new HttpsError('permission-denied', 'No tenés permisos para generar los PDFs de evidencia de este documento.');
}

async function generateArtifacts(projectId, docId, context) {
  const projectRef = db.collection('projects').doc(projectId);
  const docRef = projectRef.collection('documents').doc(docId);
  const [projectSnap, docSnap, sigSnap] = await Promise.all([
    projectRef.get(),
    docRef.get(),
    docRef.collection('signatures').get(),
  ]);
  if (!projectSnap.exists || !docSnap.exists) throw new HttpsError('not-found', 'Proyecto o documento inexistente.');
  const project = { id: projectSnap.id, ...projectSnap.data() };
  const docu = { id: docSnap.id, projectId, ...docSnap.data() };
  const signatures = sigSnap.docs.map((d) => ({ id: d.id, ...d.data() }));
  if (!signatures.length) throw new HttpsError('failed-precondition', 'El documento todavía no tiene firmas.');
  if (!docu.storagePath) throw new HttpsError('failed-precondition', 'El documento no tiene archivo asociado en Storage.');

  if(!docu.storagePath.startsWith(`projects/${projectId}/documents/${docId}/`))throw new HttpsError('failed-precondition','El original no pertenece a este documento.');
  const [originalBuffer] = await bucket.file(docu.storagePath).download();
  const originalSha256 = sha256(originalBuffer);
  if (docu.sha256 && originalSha256 !== docu.sha256) {
    throw new HttpsError('failed-precondition', 'El hash del archivo actual no coincide con el hash guardado. No se generan artefactos.');
  }

  const signedPdfBytes = await buildSignedPdf({ originalBytes: originalBuffer, project, docu, signatures, originalSha256, context });
  const signedPdfSha256 = sha256(Buffer.from(signedPdfBytes));
  const certificateBytes = await buildEvidenceCertificatePdf({ project, docu, signatures, originalSha256, signedPdfSha256, context });
  const certificateSha256 = sha256(Buffer.from(certificateBytes));

  const base = `projects/${projectId}/artifacts/${docId}/${randomUUID()}`;
  const signedPdfPath = `${base}/${safeFileName(docu.title || docu.fileName || 'documento')}-firmado-gb-sign.pdf`;
  const certificatePdfPath = `${base}/${safeFileName(docu.title || docu.fileName || 'documento')}-certificado-evidencia-gb-sign.pdf`;

  await Promise.all([
    bucket.file(signedPdfPath).save(Buffer.from(signedPdfBytes), {
      resumable: false,
      contentType: 'application/pdf',
      metadata: { metadata: { projectId, docId, artifactType: 'signedPdf', originalSha256, signedPdfSha256, generatedByUid: context.generatedByUid || '' } },
    }),
    bucket.file(certificatePdfPath).save(Buffer.from(certificateBytes), {
      resumable: false,
      contentType: 'application/pdf',
      metadata: { metadata: { projectId, docId, artifactType: 'evidenceCertificate', originalSha256, signedPdfSha256, certificateSha256, generatedByUid: context.generatedByUid || '' } },
    }),
  ]);

  const signedEmails = signatures.map((s) => normalizeEmail(s.email));
  const signerEmails = (docu.signerEmails || []).map(normalizeEmail);
  const signatureByEmail = new Map(signatures.map((s) => [normalizeEmail(s.email), s]));
  const publicSignatureStatus = signerEmails.map((email) => {
    const sig = signatureByEmail.get(email);
    return sig ? {
      email,
      status: 'signed',
      displayName: sig.displayName || '',
      signedAtIso: sig.signedAtIso || '',
      signedByUid: sig.uid || sig.authUid || '',
    } : {
      email,
      status: 'pending',
      displayName: '',
      signedAtIso: '',
      signedByUid: '',
    };
  });
  const allSigned = signerEmails.length > 0 && signerEmails.every((e) => signedEmails.includes(e));

  const signatureVersion = list => JSON.stringify(list.map(sig=>[sig.uid||sig.authUid,normalizeEmail(sig.email),sig.documentSha256,sig.signedAtIso]).sort((a,b)=>String(a[0]).localeCompare(String(b[0]))));
  let stale=false;
  await db.runTransaction(async tx=>{
    const current=await tx.get(docRef);
    const latest=await tx.get(docRef.collection('signatures'));
    if(current.data()?.sha256!==originalSha256)throw new HttpsError('failed-precondition','La versión del original cambió.');
    if(signatureVersion(latest.docs.map(d=>d.data()))!==signatureVersion(signatures)){stale=true;return;}
    tx.set(docRef,{
    status: allSigned ? 'completed' : 'partially_signed',
    signatureStatus: publicSignatureStatus,
    serverArtifacts: {
      signedPdfPath,
      certificatePdfPath,
      originalSha256,
      signedPdfSha256,
      certificateSha256,
      generatedAt: FieldValue.serverTimestamp(),
      generatedAtIso: new Date().toISOString(),
      generatedByUid: context.generatedByUid || '',
      generatedByEmail: context.generatedByEmail || '',
      generator: 'Cloud Functions / pdf-lib',
      evidenceVersion: 'server-v1',
    },
    updatedAt: FieldValue.serverTimestamp(),
  }, { merge: true });
  });
  if(stale){if((context.attempt||0)>=3)throw new HttpsError('aborted','Hay nuevas firmas. Volvé a generar los documentos.');return generateArtifacts(projectId,docId,{...context,attempt:(context.attempt||0)+1});}

  await db.collection('artifactEvents').add({
    projectId,
    docId,
    signedPdfPath,
    certificatePdfPath,
    originalSha256,
    signedPdfSha256,
    certificateSha256,
    generatedByUid: context.generatedByUid || '',
    generatedByEmail: context.generatedByEmail || '',
    reason: context.reason || '',
    createdAt: FieldValue.serverTimestamp(),
  });

  return { signedPdfPath, certificatePdfPath, originalSha256, signedPdfSha256, certificateSha256, status: allSigned ? 'completed' : 'partially_signed' };
}

export const deleteDocument = onCall({ timeoutSeconds: 120, memory: '512MiB' }, async (request) => {
  const auth = requireAuth(request);
  await requireAdmin(auth.uid);
  const data = request.data || {};
  const projectId = cleanId(data.projectId, 'projectId');
  const docId = cleanId(data.docId, 'docId');
  const result = await deleteDocumentCascade(projectId, docId);
  return { ok: true, ...result };
});

export const deleteProject = onCall({ timeoutSeconds: 300, memory: '1GiB' }, async (request) => {
  const auth = requireAuth(request);
  await requireAdmin(auth.uid);
  const data = request.data || {};
  const projectId = cleanId(data.projectId, 'projectId');
  const projectRef = db.collection('projects').doc(projectId);
  const projectSnap = await projectRef.get();
  if (!projectSnap.exists) throw new HttpsError('not-found', 'El proyecto no existe.');

  if(projectSnap.data().portalManaged) throw new HttpsError('failed-precondition','Los proyectos integrados se administran desde GOAT.');
  const docsSnap = await projectRef.collection('documents').get();
  if(docsSnap.docs.some(d=>d.data().portalManaged||d.data().signatureLocked)) throw new HttpsError('failed-precondition','El proyecto contiene documentos que deben conservarse.');
  let deletedDocuments = 0;
  let deletedSignatures = 0;
  let deletedRequests = 0;
  for (const d of docsSnap.docs) {
    const result = await deleteDocumentCascade(projectId, d.id, { skipProjectCheck: true });
    deletedDocuments += 1;
    deletedSignatures += result.deletedSignatures || 0;
    deletedRequests += result.deletedRequests || 0;
  }

  const membersSnap = await projectRef.collection('members').get();
  await deleteRefsInChunks(membersSnap.docs.map((d) => d.ref));
  await deleteStoragePrefix(`projects/${projectId}/`);
  await projectRef.delete();

  return { ok: true, deletedDocuments, deletedMembers: membersSnap.size, deletedSignatures, deletedRequests };
});

async function requireAdmin(uid) {
  const snap = await db.collection('admins').doc(uid).get();
  if (!snap.exists) throw new HttpsError('permission-denied', 'Solo un administrador puede borrar proyectos o documentos.');
}

async function deleteDocumentCascade(projectId, docId, options = {}) {
  const projectRef = db.collection('projects').doc(projectId);
  const docRef = projectRef.collection('documents').doc(docId);
  if (!options.skipProjectCheck) {
    const projectSnap = await projectRef.get();
    if (!projectSnap.exists) throw new HttpsError('not-found', 'El proyecto no existe.');
  }
  const docSnap = await docRef.get();
  if (!docSnap.exists) throw new HttpsError('not-found', 'El documento no existe.');
  if(docSnap.data().portalManaged || docSnap.data().signatureLocked) throw new HttpsError('failed-precondition','La declaración se conserva desde GOAT y no puede eliminarse.');

  await db.runTransaction(async tx => {
    const current = await tx.get(docRef);
    const history = await tx.get(docRef.collection('signatures').limit(1));
    if (!history.empty || current.data()?.signatureLocked || current.data()?.portalManaged)
      throw new HttpsError('failed-precondition','Se conserva el documento con firmas.');
    tx.update(docRef, {status:'cancelled',signatureLocked:true});
  });


  const requestsSnap = await db.collection('signatureRequests')
    .where('projectId', '==', projectId)
    .where('docId', '==', docId)
    .get();
  await deleteRefsInChunks(requestsSnap.docs.map((d) => d.ref));

  await deleteStoragePrefix(`projects/${projectId}/documents/${docId}/`);
  await deleteStoragePrefix(`projects/${projectId}/artifacts/${docId}/`);
  await docRef.delete();

  return { deletedSignatures: 0, deletedRequests: requestsSnap.size };
}

async function deleteRefsInChunks(refs) {
  for (let i = 0; i < refs.length; i += 450) {
    const batch = db.batch();
    refs.slice(i, i + 450).forEach((ref) => batch.delete(ref));
    await batch.commit();
  }
}

async function deleteStoragePrefix(prefix) {
  try {
    await bucket.deleteFiles({ prefix, force: true });
  } catch (err) {
    if (err?.code === 404) return;
    console.warn(`No se pudieron borrar archivos con prefijo ${prefix}:`, err?.message || err);
  }
}

function drawCompletedFields(pdf, fonts, fields) {
  for (const f of fields) {
    const page = pdf.getPage(f.page - 1);
    const {width,height} = page.getSize();
    const size = Math.min(12, height*f.h*.72, (width*f.w-4)/fonts.regular.widthOfTextAtSize(f.value,1));
    if (size < 6) throw Error('El texto de ' + f.label + ' no entra en la página ' + f.page + '. Acortalo o pedí un campo más ancho.');
    page.drawText(f.value, {font:fonts.regular, size, x:width*f.x+2, y:height*(1-f.y-f.h/2)-size*.33});
  }
}

async function buildSignedPdf({ originalBytes, project, docu, signatures, originalSha256, context }) {
  const pdfDoc = await PDFDocument.load(originalBytes, { ignoreEncryption: false });
  const fonts = await loadPdfFonts(pdfDoc);
  pdfDoc.setTitle(`${docu.title || docu.fileName || 'Documento'} - firmado electrónicamente por GB Sign`);
  pdfDoc.setSubject('PDF con firmas electrónicas visuales y certificado de evidencia generado en servidor por GB Sign.');
  pdfDoc.setKeywords(['GB Sign', 'firma electrónica', 'evidencia', originalSha256 || '']);
  pdfDoc.setProducer('GB Sign Cloud Functions');
  pdfDoc.setCreator('GB Sign');
  pdfDoc.setModificationDate(new Date());

  for (const sig of signatures) {
    // Historical signatures authorize only the original, singular field.
    const legacy = sig.signatureField || (docu.signatureFields || []).find(f => f.id === sig.fieldId || normalizeEmail(f.signerEmail) === normalizeEmail(sig.email));
    for (const field of sig.signatureFields || (legacy ? [legacy] : [])) {
      const pageIndex = Math.max(0, Math.min(pdfDoc.getPageCount() - 1, Number(field.page || 1) - 1));
      await drawSignatureStamp(pdfDoc, pdfDoc.getPage(pageIndex), field, sig, fonts);
    }
    drawCompletedFields(pdfDoc, fonts, sig.completedFields || []);
  }

  await appendEvidencePages(pdfDoc, { project, docu, signatures, originalSha256, signedPdfSha256: '', fonts, context, includeLegalNote: true });
  return pdfDoc.save();
}

async function buildEvidenceCertificatePdf({ project, docu, signatures, originalSha256, signedPdfSha256, context }) {
  const pdfDoc = await PDFDocument.create();
  const fonts = await loadPdfFonts(pdfDoc);
  pdfDoc.setTitle(`${docu.title || docu.fileName || 'Documento'} - certificado de evidencia GB Sign`);
  pdfDoc.setSubject('Certificado de evidencia de firma electrónica generado en servidor por GB Sign.');
  pdfDoc.setKeywords(['GB Sign', 'firma electrónica', 'certificado de evidencia', originalSha256 || '', signedPdfSha256 || '']);
  pdfDoc.setProducer('GB Sign Cloud Functions');
  pdfDoc.setCreator('GB Sign');
  pdfDoc.setCreationDate(new Date());
  await appendEvidencePages(pdfDoc, { project, docu, signatures, originalSha256, signedPdfSha256, fonts, context, includeLegalNote: true });
  return pdfDoc.save();
}

async function loadPdfFonts(pdfDoc) {
  return {
    regular: await pdfDoc.embedFont(StandardFonts.Helvetica),
    bold: await pdfDoc.embedFont(StandardFonts.HelveticaBold),
    italic: await pdfDoc.embedFont(StandardFonts.HelveticaOblique),
  };
}

async function drawSignatureStamp(pdfDoc, page, field, sig, fonts) {
  const { width, height } = page.getSize();
  const fieldW = Math.max(1, Number(field.w || 0.28) * width);
  const fieldH = Math.max(1, Number(field.h || 0.075) * height);
  const boxW = (sig.signatureFields || field.kind === 'signature') ? fieldW : Math.min(width - 24, Math.max(MIN_SIGNATURE_BOX_W_PT, Math.min(fieldW, MAX_SIGNATURE_BOX_W_PT)));
  const boxH = (sig.signatureFields || field.kind === 'signature') ? fieldH : Math.min(height - 24, Math.max(MIN_SIGNATURE_BOX_H_PT, Math.min(fieldH, MAX_SIGNATURE_BOX_H_PT)));
  const fieldX = Number(field.x || 0) * width;
  const fieldY = height - (Number(field.y || 0) * height) - fieldH;
  const rawX = fieldX + Math.max(0, (fieldW - boxW) / 2);
  const rawY = fieldY + Math.max(0, (fieldH - boxH) / 2);
  const x = (sig.signatureFields || field.kind === 'signature') ? rawX : Math.max(12, Math.min(width - boxW - 12, rawX));
  const y = (sig.signatureFields || field.kind === 'signature') ? rawY : Math.max(12, Math.min(height - boxH - 12, rawY));
  const pad = Math.max(3, Math.min(6, boxH * 0.075));
  const canShowMeta = true;
  const metaH = canShowMeta ? Math.min(23, Math.max(14, boxH * 0.25)) : 0;

  page.drawRectangle({ x, y, width: boxW, height: boxH, borderColor: rgb(0.08, 0.08, 0.08), borderWidth: 0.9, color: rgb(1, 1, 1), opacity: 0.94 });
  if (canShowMeta) {
    page.drawLine({ start: { x: x + pad, y: y + metaH + 1 }, end: { x: x + boxW - pad, y: y + metaH + 1 }, thickness: 0.5, color: rgb(0.1, 0.1, 0.1) });
  }

  const signatureAreaH = Math.max(8, boxH - metaH - pad * 1.5);
  const signatureY = y + metaH + Math.max(2, pad * 0.45);
  if (sig.signatureType === 'drawn' && sig.signatureImage) {
    try {
      const png = await pdfDoc.embedPng(dataUrlToBuffer(sig.signatureImage));
      const dims = fitImage(png, boxW - pad * 1.2, signatureAreaH);
      page.drawImage(png, { x: x + (boxW - dims.width) / 2, y: signatureY + Math.max(0, (signatureAreaH - dims.height) / 2), width: dims.width, height: dims.height });
    } catch {
      drawFittedText(page, sig.displayName || sig.typedName || sig.email || 'Firma', fonts.italic, x + pad, signatureY + signatureAreaH * 0.38, boxW - pad * 2, Math.min(22, signatureAreaH * 0.55), 6);
    }
  } else {
    drawFittedText(page, sig.typedName || sig.displayName || sig.email || 'Firma', fonts.italic, x + pad, signatureY + signatureAreaH * 0.35, boxW - pad * 2, Math.min(24, Math.max(10, signatureAreaH * 0.55)), 6);
  }

  if (canShowMeta) {
    const line1 = `DNI ${sig.dni || '-'} · ${sig.displayName || sig.typedName || 'Firmante'}`;
    const line2 = `${sig.email || '-'} · ${compactDate(sig)}`;
    const size1 = Math.min(6.6, Math.max(4.6, metaH * 0.26));
    const size2 = Math.min(5.8, Math.max(4.2, metaH * 0.22));
    drawFittedText(page, line1, fonts.bold, x + pad, y + metaH - size1 - 2, boxW - pad * 2, size1, 4);
    drawFittedText(page, line2, fonts.regular, x + pad, y + 3.2, boxW - pad * 2, size2, 4);
  }
}

function drawFittedText(page, text, font, x, y, maxWidth, maxSize, minSize = 4) {
  text = Array.from(String(text||'')).map(c=>printable(c)?c:'?').join('');
  const size = fitTextSize(font, text, maxWidth, maxSize, minSize);
  const clean = truncateToWidth(font, text, maxWidth, size);
  page.drawText(clean, { x, y, size, font, color: rgb(0.06, 0.06, 0.06), maxWidth });
}

function fitTextSize(font, text, maxWidth, maxSize, minSize = 4) {
  let size = Math.max(minSize, maxSize);
  while (size > minSize && font.widthOfTextAtSize(String(text || ''), size) > maxWidth) size -= 0.5;
  return Math.max(minSize, size);
}

function truncateToWidth(font, text, maxWidth, size) {
  const value = String(text || '');
  if (font.widthOfTextAtSize(value, size) <= maxWidth) return value;
  let next = value;
  while (next.length > 3 && font.widthOfTextAtSize(`${next}…`, size) > maxWidth) next = next.slice(0, -1);
  return `${next}…`;
}

async function appendEvidencePages(pdfDoc, { project, docu, signatures, originalSha256, signedPdfSha256, fonts, context, includeLegalNote = true }) {
  const margin = 42;
  let page = pdfDoc.addPage([595.28, 841.89]);
  let y = 792;

  const newPage = () => { page = pdfDoc.addPage([595.28, 841.89]); y = 792; };
  const ensure = (needed = 80) => { if (y < margin + needed) newPage(); };
  const printablePdf = value => [...String(value)].map(char=>printable(char)?char:'?').join('');
  const text = (value, opts = {}) => {
    const size = opts.size || 10;
    const font = opts.bold ? fonts.bold : opts.italic ? fonts.italic : fonts.regular;
    const color = opts.color || rgb(0.08, 0.08, 0.08);
    const lines = wrapText(printablePdf(value ?? ''), opts.maxChars || 92);
    for (const line of lines) {
      ensure(size + 6);
      page.drawText(line, { x: opts.x || margin, y, size, font, color, maxWidth: 510 });
      y -= size + 5;
    }
  };
  const row = (label, value) => {
    ensure(28);
    page.drawText(label, { x: margin, y, size: 9, font: fonts.bold, color: rgb(0.16, 0.16, 0.16), maxWidth: 135 });
    const lines = wrapText(printablePdf(value ?? '-'), 74);
    for (const line of lines) {
      ensure(16);
      page.drawText(line, { x: margin + 145, y, size: 9, font: fonts.regular, color: rgb(0.08, 0.08, 0.08), maxWidth: 365 });
      y -= 13;
    }
    y -= 3;
  };

  page.drawText('GB Sign', { x: margin, y: 805, size: 16, font: fonts.bold, color: rgb(0.02, 0.02, 0.02) });
  page.drawText('Certificado de evidencia de firma electrónica', { x: margin, y: 780, size: 20, font: fonts.bold, color: rgb(0.02, 0.02, 0.02) });
  y = 746;

  text('Este certificado fue generado por una Cloud Function de Firebase después de verificar la sesión autenticada del firmante y los permisos asociados al documento.', { size: 10, maxChars: 88 });
  y -= 8;

  row('Proyecto', `${project.name || '-'}${project.client ? ` · ${project.client}` : ''}`);
  row('Documento', `${docu.title || '-'} · ${docu.fileName || '-'}`);
  row('ID documento', docu.id || '-');
  row('Hash SHA-256 original', originalSha256 || docu.sha256 || '-');
  if (signedPdfSha256) row('Hash PDF firmado', signedPdfSha256);
  row('Generado por', `${context?.generatedByEmail || '-'} · UID ${context?.generatedByUid || '-'}`);
  row('Fecha generación', new Intl.DateTimeFormat('es-AR', { dateStyle: 'full', timeStyle: 'long', timeZone: 'America/Argentina/Buenos_Aires' }).format(new Date()) + ' (Argentina)');
  row('Motor de generación', 'Firebase Cloud Functions + Firebase Admin SDK + pdf-lib');
  row('Cantidad de firmantes', `${signatures.length} firma(s) registradas de ${(docu.signerEmails || []).length} firmante(s) solicitados.`);

  if (includeLegalNote) {
    y -= 8;
    text('Nota legal operativa', { size: 12, bold: true, maxChars: 88 });
    text('GB Sign registra firmas electrónicas con evidencia de autenticación de cuenta verificada/Firebase, intención, consentimiento, DNI declarado, hash de integridad del documento, fecha/hora de servidor y generación de artefactos por backend. No reemplaza una firma digital certificada con autoridad certificante.', { size: 9, maxChars: 94 });
  }

  y -= 10;
  text('Detalle de firmas', { size: 14, bold: true, maxChars: 88 });

  for (const [index, sig] of signatures.entries()) {
    ensure(250);
    page.drawRectangle({ x: margin, y: y - 6, width: 511, height: 1, color: rgb(0.88, 0.88, 0.88) });
    y -= 24;
    text(`Firma ${index + 1}: ${sig.displayName || sig.typedName || sig.email || 'Firmante'}`, { size: 12, bold: true, maxChars: 88 });
    row('Email autenticado', sig.email || '-');
    row('UID Firebase', sig.uid || sig.authUid || '-');
    row('Email verificado', sig.authEmailVerified ? 'Sí, reportado por Firebase Authentication' : 'No informado');
    row('DNI declarado', sig.dni ? `${sig.dni} (${sig.dniConfirmed ? 'confirmado por el firmante' : 'sin confirmación'})` : '-');
    row('Fecha y hora servidor', signedAtText(sig));
    row('Tipo de firma', sig.signatureType === 'drawn' ? 'Firma dibujada con mouse/touch' : 'Firma cursiva generada con nombre');
    row('Hash firmado', sig.documentSha256 || docu.sha256 || '-');
    if (sig.reviewSha256) {
      row('Hash de revisión', sig.reviewSha256);
      for (const f of [...sig.signatureFields,...sig.completedFields])
        row('Página ' + f.page + ' · ' + (isStamp(f) ? 'Firma' : 'Dato'),
          (isStamp(f) ? f.id : f.label + ' · ' + f.value) + ' (' + [f.x,f.y,f.w,f.h].join(', ') + ')');
    } else row('Campo visual', sig.fieldId || sig.signatureField?.id || '-');
    row('IP registrada', sig.ipAddress || '-');
    row('User agent', sig.userAgent || sig.clientEvidence?.userAgent || '-');
    row('Acción de intención', sig.intentAction || '-');
    row('Texto aceptado', sig.acceptedText || 'Consentimiento registrado en evidencia histórica');

    ensure(82);
    page.drawText('Representación visual de la firma:', { x: margin, y, size: 9, font: fonts.bold, color: rgb(0.12, 0.12, 0.12) });
    y -= 68;
    page.drawRectangle({ x: margin, y, width: 220, height: 56, borderColor: rgb(0.18, 0.18, 0.18), borderWidth: 0.8, color: rgb(1, 1, 1), opacity: 0.95 });
    if (sig.signatureType === 'drawn' && sig.signatureImage) {
      try {
        const png = await pdfDoc.embedPng(dataUrlToBuffer(sig.signatureImage));
        const dims = fitImage(png, 204, 46);
        page.drawImage(png, { x: margin + 8 + (204 - dims.width) / 2, y: y + 5 + (46 - dims.height) / 2, width: dims.width, height: dims.height });
      } catch {
        page.drawText('Firma dibujada registrada', { x: margin + 10, y: y + 23, size: 12, font: fonts.italic });
      }
    } else {
      drawFittedText(page, printablePdf(sig.typedName || sig.displayName || sig.email || 'Firma'), fonts.italic,margin+10,y+22,200,21,5);
    }
    y -= 22;
  }
}

function requireAuth(request) {
  if (!request.auth?.uid || !request.auth?.token?.email || request.auth.token.email_verified!==true) throw new HttpsError('unauthenticated', 'Ingresá con una cuenta verificada para firmar.');
  const provider = signingIdentityProvider(request.auth.token);
  return { uid: request.auth.uid, email: normalizeEmail(request.auth.token.email), name: request.auth.token.name || '', provider };
}
function cleanId(value, name) {
  const v = String(value || '').trim();
  if (!/^[A-Za-z0-9_-]{6,160}$/.test(v)) throw new HttpsError('invalid-argument', `${name} inválido.`);
  return v;
}
function normalizeEmail(value = '') { return String(value || '').trim().toLowerCase(); }
function emailKey(value = '') { return normalizeEmail(value).replace(/[^a-z0-9]/g, '_'); }
function signatureRequestId(projectId, docId, signerEmail) { return `${projectId}_${docId}_${emailKey(signerEmail)}`; }
function normalizeDni(value = '') { return String(value || '').replace(/\D/g, '').slice(0, 12); }
function isPngDataUrl(value = '') { return /^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(String(value || '')) && String(value).length < 800000; }
function sanitizeClientEvidence(v) {
  return {
    userAgent: String(v.userAgent || '').slice(0, 500),
    timezone: String(v.timezone || '').slice(0, 80),
    language: String(v.language || '').slice(0, 40),
    screen: {
      width: Number(v.screen?.width || 0) || null,
      height: Number(v.screen?.height || 0) || null,
      pixelRatio: Number(v.screen?.pixelRatio || 1) || 1,
    },
  };
}
function getIp(request) {
  const forwarded = request.rawRequest?.headers?.['x-forwarded-for'];
  if (Array.isArray(forwarded)) return forwarded[0]?.split(',')[0]?.trim() || '';
  return String(forwarded || request.rawRequest?.ip || '').split(',')[0].trim().slice(0, 80);
}
function sha256(bytes) { return createHash('sha256').update(Buffer.from(bytes)).digest('hex'); }
function dataUrlToBuffer(dataUrl = '') { return Buffer.from(String(dataUrl).split(',')[1] || '', 'base64'); }
function fitImage(image, maxWidth, maxHeight) { const scale = Math.min(maxWidth / image.width, maxHeight / image.height); return { width: image.width * scale, height: image.height * scale }; }
function signedAtDate(sig) { return sig?.signedAt?.toDate ? sig.signedAt.toDate() : sig?.signedAtIso ? new Date(sig.signedAtIso) : sig?.signedAt ? new Date(sig.signedAt) : null; }
function signedAtText(sig) { const d = signedAtDate(sig); if (!d || Number.isNaN(d.getTime())) return 'Fecha no disponible'; return new Intl.DateTimeFormat('es-AR', { dateStyle: 'full', timeStyle: 'long', timeZone: 'America/Argentina/Buenos_Aires' }).format(d) + ' (Argentina)'; }
function compactDate(sig) { const d = signedAtDate(sig); if (!d || Number.isNaN(d.getTime())) return 'fecha no disponible'; return new Intl.DateTimeFormat('es-AR', { dateStyle: 'short', timeStyle: 'short', timeZone: 'America/Argentina/Buenos_Aires' }).format(d); }
function safeFileName(value = 'documento') { return String(value || 'documento').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 90) || 'documento'; }
function wrapText(value, maxChars = 90) {
  const words = String(value || '').replace(/\s+/g, ' ').trim().split(' ');
  const lines = [];
  let line = '';
  for (const word of words) {
    if ((line + ' ' + word).trim().length > maxChars && line) { lines.push(line); line = word; }
    else line = (line + ' ' + word).trim();
  }
  if (line) lines.push(line);
  return lines.length ? lines : ['-'];
}
