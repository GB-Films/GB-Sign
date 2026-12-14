import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {PDFDocument,decodePDFRawStream} from 'pdf-lib'
import {initializeTestEnvironment,assertFails,assertSucceeds} from '@firebase/rules-unit-testing'
import {doc,getDoc,updateDoc} from 'firebase/firestore'
import {getBytes,ref,uploadBytes} from 'firebase/storage'
import {layoutKey,SLOT} from '../functions/layout.js'
import {NATIVE_CONSENT,PORTAL_CONSENT} from '../functions/signingPolicy.js'
import {createRequire} from 'node:module'
const require = createRequire(new URL('../functions/package.json',import.meta.url))
const {getFirestore}=require('firebase-admin/firestore')
const {getStorage}=require('firebase-admin/storage')

for(const key of ['FIRESTORE_EMULATOR_HOST','FIREBASE_STORAGE_EMULATOR_HOST'])
  assert.match(process.env[key]||'',/^(localhost|127\.0\.0\.1):\d+$/)
const project='demo-gb-sign-access'
assert.equal(process.env.GCLOUD_PROJECT,project)
const bucketName=process.env.FIREBASE_STORAGE_BUCKET=project+'.appspot.com'
const env=await initializeTestEnvironment({projectId:project})
const {generateDocumentArtifacts,signDocument,deleteDocument}=await import('../functions/index.js')
const db=getFirestore(), bucket=getStorage().bucket(bucketName)
const email=n=>n+'@example.test'
const caller=(n,data)=>({auth:{uid:n,token:{email:email(n),email_verified:true,firebase:{sign_in_provider:'google.com'}}},data})
const client=n=>env.authenticatedContext(n,caller(n).auth.token)
const projectId='folder123', templateId='template123'
const folder=db.doc('projects/'+projectId)
const t=folder.collection('documents').doc(templateId)
const fields=[
  {id:'left',page:1,x:.06383122,y:.59150513,w:.28556071,h:.07601672},
  {id:'right',page:1,x:.53080696,y:.59150513,w:.31915608,h:.07601672},
  {id:'last',page:18,x:.12,y:.7,w:.3,h:.08},
  {id:'address',kind:'address',label:'Domicilio',page:1,x:.10,y:.20,w:.62,h:.04},
  ...[1,18].map(page=>({id:'dni'+page,page,kind:'dni',label:'DNI',x:.11,y:.3,w:.2,h:.025}))
].map(f=>({kind:'signature',label:'Firma',...f,signerEmail:SLOT}))
const pdf=await PDFDocument.create()
for(let n=0;n<18;n++)pdf.addPage([595.32,841.92])
const bytes=Buffer.from(await pdf.save())
const hash=b=>createHash('sha256').update(Buffer.from(b)).digest('hex')
const sha256=hash(bytes)
const storagePath=t.path+'/blank.pdf'
const payload={projectId,templateId,layoutKey:layoutKey(fields),sha256,recipients:[email('ana'),' ANA@example.test ',email('bea')]}
const batch=(data=payload,user='owner')=>generateDocumentArtifacts.run(caller(user,{...data,action:'prepareTemplateCopies'}))
const expectCode=code=>e=>e.code===code
const readPage=(p,i)=>{
  const page=p.getPage(i),streams=page.node.Contents()
  return streams.asArray().map(s=>Buffer.from(decodePDFRawStream(p.context.lookup(s)).decode()).toString()).join('\n')
}
const occurrences=(s,v)=>s.split('<'+Buffer.from(v,'latin1').toString('hex').toUpperCase()+'>').length-1
try {
  await folder.set({ownerUid:'owner',collaboratorEmails:[],name:'Prueba'})
  await t.set({isTemplate:true,signerEmails:[],signatureFields:fields,sha256,storagePath,title:'Modelo',fileName:'blank.pdf',contentType:'application/pdf'})
  await bucket.file(storagePath).save(bytes,{resumable:false})
  await assert.rejects(batch(payload,'outsider'),expectCode('permission-denied'))
  await assert.rejects(batch({...payload,recipients:['mal']}),expectCode('invalid-argument'))
  await assert.rejects(batch({...payload,layoutKey:'anterior'}),expectCode('failed-precondition'))
  const races=await Promise.all([batch(),batch()])
  assert.equal(races.flatMap(r=>r.created).length,2)
  assert.equal((await batch()).existing.length,2)
  const requests=await db.collection('signatureRequests').where('projectId','==',projectId).get()
  assert.equal(requests.size,2)
  const request=who=>requests.docs.find(d=>d.data().signerEmail===email(who))
  const ana=request('ana'),bea=request('bea'),r=ana.data()
  assert.deepEqual(r.allSignerEmails,[email('ana')])
  assert.equal(JSON.stringify(r).includes(email('bea')),false)
  const target=folder.collection('documents').doc(r.docId)
  const a=client('ana'),b=client('bea'),manager=client('owner')
  const store=c=>c.storage('gs://'+bucketName)
  await assertSucceeds(getDoc(doc(a.firestore(),target.path)))
  await assertFails(getDoc(doc(b.firestore(),target.path)))
  await assertFails(getDoc(doc(b.firestore(),ana.ref.path)))
  await assertFails(getDoc(doc(a.firestore(),t.path)))
  await assertFails(getBytes(ref(store(b),r.storagePath)))
  assert.equal(hash(await getBytes(ref(store(a),r.storagePath))),sha256)
  await assertFails(updateDoc(doc(manager.firestore(),target.path),{signerEmails:[email('bea')]}))
  await assertFails(uploadBytes(ref(store(manager),r.storagePath),bytes,{contentType:'application/pdf'}))
  console.log('PASS private batch, independent copies, access, retry and simultaneous requests')
  const data={projectId,docId:r.docId,requestId:ana.id,fieldId:'left',documentSha256:sha256,dni:'12345678',
    signatureType:'typed',typedName:'Ana Prueba',acceptedText:NATIVE_CONSENT,dniConfirmed:true,reviewConfirmed:true,
    reviewedIds:['left','right','last'],fieldValues:{address:'Calle Ficticia 456'},layoutKey:layoutKey(r.signatureFields)}
  const sign=(patch={},who='ana')=>signDocument.run(caller(who,{...data,...patch}))
  await assert.rejects(sign({},'bea'),expectCode('permission-denied'))
  for(const patch of [{reviewedIds:['left']},{fieldId:'address'},{reviewConfirmed:false},{acceptedText:''},{dniConfirmed:false},
    {fieldValues:{}},{fieldValues:{address:'Prueba',dni1:'55555555'}},{fieldValues:{address:'😀'}}])
    await assert.rejects(sign(patch),expectCode('invalid-argument'))
  await assert.rejects(sign({layoutKey:'old'}),expectCode('failed-precondition'))
  await assert.rejects(sign({fieldValues:{address:'W'.repeat(120)}}),expectCode('invalid-argument'))
  assert.equal((await target.collection('signatures').get()).size,0)
  const result=await sign()
  assert.equal(result.status,'completed')
  const signed=await PDFDocument.load((await bucket.file(result.signedPdfPath).download())[0])
  const first=readPage(signed,0),last=readPage(signed,17)
  const boxes=[...first.matchAll(/1 0 0 1 ([\d.]+) ([\d.]+) cm/g)].map(m=>[Number(m[1]),Number(m[2])])
  for(const x of [38,316]) assert.ok(boxes.some(([left,bottom])=>Math.abs(left-x)<.01 && Math.abs(bottom-279.92)<.01),JSON.stringify(boxes))
  assert.equal(occurrences(first,'Ana Prueba'),2)
  assert.equal(occurrences(last,'Ana Prueba'),1)
  assert.equal(occurrences(first,'Calle Ficticia 456'),1)
  for (const p of [first,last]) assert.equal(occurrences(p,'12345678')>=1,true)
  assert.ok(signed.getPageCount()>18)
  assert.equal(hash((await bucket.file(result.certificatePdfPath).download())[0]),result.certificateSha256)
  await assertFails(getBytes(ref(store(b),result.signedPdfPath)))
  await assert.rejects(sign(),expectCode('already-exists'))
  await db.doc('admins/owner').set({role:'admin'})
  await assert.rejects(deleteDocument.run(caller('owner',{projectId,docId:r.docId})),expectCode('failed-precondition'))
  assert.equal((await batch()).existing.length,2)
  assert.equal((await bea.ref.get()).data().status,'pending')
  assert.equal((await target.get()).data().serverArtifacts.signedPdfSha256,result.signedPdfSha256)
  console.log('PASS 18 pages, two columns, repeated DNI, text, artifacts and signed immutability')
  const multi=folder.collection('documents').doc('multipleUsers')
  const multiPath=multi.path+'/multi.pdf'
  await bucket.file(multiPath).save(bytes,{resumable:false})
  const otherFields=[{...fields[0],page:2,id:'second',signerEmail:email('bea')},{...fields[3],page:2,id:'secondAddress',signerEmail:email('bea')}]
  await multi.set({signerEmails:[email('ana'),email('bea')],signatureFields:[...r.signatureFields,...otherFields],
    sha256,storagePath:multiPath,title:'Compartido'})
  for(const n of ['ana','bea']){
    const mine=n==='ana'?r.signatureFields:otherFields
    const req=db.collection('signatureRequests').doc(projectId+'_'+multi.id+'_'+n+'_example_test')
    await req.set({projectId,docId:multi.id,signerEmail:email(n),status:'pending',signatureFields:mine,storagePath:multiPath,sha256})
    const input={...data,requestId:req.id,docId:multi.id,layoutKey:layoutKey(mine)}
    if(n==='bea')Object.assign(input,{fieldId:'second',reviewedIds:['second'],fieldValues:{secondAddress:'Otra calle 17'},typedName:'Bea'})
    const out=await sign(input,n)
    assert.equal(out.status,n==='ana'?'partially_signed':'completed')
    if(n==='bea'){
      const final=await PDFDocument.load((await bucket.file(out.signedPdfPath).download())[0])
      assert.equal(occurrences(readPage(final,0),'Calle Ficticia 456'),1)
      assert.equal(occurrences(readPage(final,1),'Otra calle 17'),1)
    }
  }
  console.log('PASS two assigned signers with independent fields and preserved first signature')
  const shared=folder.collection('documents').doc('shared123')
  const path=shared.path+'/legacy.pdf'
  await bucket.file(path).save(bytes,{resumable:false})
  const people=['ana','bea']
  await shared.set({signerEmails:people.map(email),title:'Legacy',portalManaged:true,storagePath:path,sha256,
    signatureFields:people.map((name,i)=>({...fields[i],signerEmail:email(name),id:name}))})
  for (const name of people){
    const req=db.collection('signatureRequests').doc('req_'+name)
    await req.set({signerEmail:email(name),projectId,docId:shared.id,status:'pending'})
    const input=caller(name,{projectId,docId:shared.id,requestId:req.id,documentSha256:sha256,fieldId:name,
      signatureType:'typed',typedName:name,dni:'12345678',acceptedText:PORTAL_CONSENT})
    Object.assign(input.auth.token,{firebase:{sign_in_provider:'custom'},goatPortal:true,goatUid:name,identityProvider:'google.com'})
    const response=await signDocument.run(input)
    assert.equal(response.status,name==='ana'?'partially_signed':'completed')
  }
  assert.equal((await shared.collection('signatures').get()).size,2)
  console.log('PASS GOAT compatible single-field requests, two signers and signature history')
} finally { await env.cleanup();await db.terminate() }
