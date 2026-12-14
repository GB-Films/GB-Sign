// No browser session or network. Exercise React with a synthetic PDF surface and an in-memory adapter.
import assert from 'node:assert/strict'
import {registerHooks} from 'node:module'
import {readFileSync} from 'node:fs'
import {transformSync} from 'rolldown/utils'
import {JSDOM} from 'jsdom'
import {act,createElement as h,useState} from 'react'
import {sha256File} from '../src/utils.js'

const {window}=new JSDOM('<main></main>',{pretendToBeVisual:true,url:'https://example.test/'})
const {document}=window
Object.assign(globalThis,{window,document,IS_REACT_ACT_ENVIRONMENT:true,requestAnimationFrame:window.requestAnimationFrame,
  cancelAnimationFrame:window.cancelAnimationFrame,getComputedStyle:window.getComputedStyle,ResizeObserver:class {observe(){} disconnect(){}},
  submissions:[],alert:message=>{throw Error(message)}})
window.HTMLCanvasElement.prototype.getContext=()=>({scale(){}})
window.HTMLElement.prototype.scrollIntoView=()=>{}
const {createRoot}=await import('react-dom/client')
const stub=[
  'export const auth={},db={},storage={},functions={},provider={},ref=()=>{},doc=()=>{},onSnapshot=()=>()=>{},',
  'getBlob=async()=>new Blob(["fake"]),httpsCallable=()=>async data=>globalThis.submissions.push(data),',
  'serverTimestamp=()=>{},setDoc=async()=>{},addDoc=()=>{},collection=()=>{},orderBy=()=>{},query=()=>{},',
  'updateDoc=()=>{},where=()=>{},writeBatch=()=>{},uploadBytes=()=>{},onAuthStateChanged=()=>{},',
  'signInWithPopup=()=>{},signOut=()=>{},sendEmailVerification=()=>{};'
].join('')
const pdfStub='export const GlobalWorkerOptions={},getDocument=()=>({promise:Promise.resolve({numPages:2,getPage:async()=>({getViewport:()=>({width:600,height:800}),render:()=>({promise:Promise.resolve()})})})})'
const mock=source=>({url:'data:text/javascript,'+encodeURIComponent(source),format:'module',shortCircuit:true})
const hooks=registerHooks({
  resolve(specifier,ctx,next){
    if(specifier.startsWith('firebase/')||specifier==='./firebase')return mock(stub)
    if(specifier.startsWith('https://cdn.jsdelivr.net/'))return mock(pdfStub)
    if(specifier==='./utils')return next('./utils.js',ctx)
    return next(specifier,ctx)
  },
  load(url,ctx,next){
    if(!url.endsWith('.jsx'))return next(url,ctx)
    let source=readFileSync(new URL(url),'utf8').replaceAll('import.meta.env.','({}).')
    if(url.endsWith('App.jsx'))source+='\nexport {SigningRoom,SignatureFieldDesigner};'
    return {shortCircuit:true,format:'module',source:transformSync('ui.jsx',source).code}
  }
})
const {SigningRoom,SignatureFieldDesigner}=await import('../src/App.jsx')
const root=createRoot(document.querySelector('main'))
const all=s=>[...document.querySelectorAll(s)]
const button=label=>all('button').find(b=>b.textContent.trim()===label)
const click=element=>act(async()=>element.click())
const user={uid:'user',email:'user@example.test',displayName:'Firma de prueba'}
let layout
function Editor(){
  const [fields,change]=useState([])
  layout=fields
  return h(SignatureFieldDesigner,{fields,onChange:change,fileUrl:'blob:fixture',fileName:'doc.pdf',contentType:'application/pdf',signerEmails:[user.email]})
}
async function place(page,x,y){
  await click(button('Colocar campo'))
  const box=all('.signatureOverlay')[page-1]
  box.getBoundingClientRect=()=>({left:0,top:0,width:600,height:800})
  for(const [name,clientX,clientY] of [['pointerdown',x,y],['pointermove',x+175,y+65],['pointerup',x+175,y+65]])
    await act(async()=>box.dispatchEvent(new window.MouseEvent(name,{bubbles:true,clientX,clientY})))
}
try {
  await act(async()=>root.render(h(Editor)))
  await place(1,38,490);await place(1,315,490);await place(2,38,490)
  assert.equal(new Set(layout.map(f=>f.id)).size,3)
  await place(2,38,490)
  assert.match(document.querySelector('[role=alert]').textContent,/superpuestos/)
  assert.equal(layout.length,3)
  const kind=all('.designerToolbar select')[1]
  await act(async()=>{kind.value='address';kind.dispatchEvent(new window.Event('change',{bubbles:true}))})
  await place(1,100,160)
  assert.equal(layout.length,4)
  const request={id:'request',projectId:'project',docId:'copy',signatureFields:layout,storagePath:'fake.pdf',fileName:'doc.pdf',sha256:await sha256File(new Blob(['fake']))}
  await act(async()=>root.render(h(SigningRoom,{request,user})))
  for(let i=0;i<20 && !all('.signatureRect').length;i++) await act(async()=>{await new Promise(resolve=>setTimeout(resolve,10))})
  const confirm=button('Confirmar firma electrónica')
  assert.ok(confirm.disabled)
  await click(button('Nombre cursiva'))
  for(const f of layout.slice(0,3)) await click(document.querySelector('[data-signature-field-id="'+f.id+'"]'))
  assert.equal(all('.signatureVisual').length,3)
  async function input(id,value) {
    const node=document.getElementById('input-'+id)
    await act(async()=>{
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,'value').set.call(node,value)
      node.dispatchEvent(new window.Event('input',{bubbles:true}))
    })
  }
  await input('dni','12345678')
  const [dni,review,consent]=all('input[type=checkbox]')
  await click(dni)
  assert.ok(review.disabled)
  await input(layout[3].id,'Calle de prueba 123')
  await click(review);await click(consent)
  assert.equal(confirm.disabled,false)
  await input(layout[3].id,'Calle de prueba 456')
  assert.ok(confirm.disabled && !consent.checked && !review.checked)
  await click(review);await click(consent);await click(confirm)
  assert.equal(submissions.length,1)
  assert.deepEqual(submissions[0].reviewedIds,layout.slice(0,3).map(f=>f.id))
  assert.equal(submissions[0].fieldValues[layout[3].id],'Calle de prueba 456')
  console.log('PASS editor, 3 signature locations, overlap, mandatory address, preview, reset consent, one submission')
}finally{await act(async()=>root.unmount());hooks.deregister();window.close()}
