import { checkPages, SLOT, isStamp, extended, validEmail, checkLayout, layoutKey, reviewFields } from '../functions/layout.js';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import QRCode from 'qrcode';
import {
  addDoc, collection, doc, onSnapshot, orderBy, query,
  serverTimestamp, setDoc, updateDoc, where, writeBatch
} from 'firebase/firestore';
import { httpsCallable } from 'firebase/functions';
import { getBlob, ref, uploadBytes } from 'firebase/storage';
import { onAuthStateChanged, signInWithPopup, signOut, sendEmailVerification } from 'firebase/auth';
import {
  ArrowRight, CheckCircle2, ChevronDown, ClipboardCopy, Download, ExternalLink,
  FileCheck2, FileSignature, FolderKanban, FolderPlus, LayoutDashboard,
  LockKeyhole, LogOut, Mail, Menu, PenLine, Plus, QrCode, Settings,
  ShieldCheck, Smartphone, Trash2, Upload, UserCircle, Users, X
} from 'lucide-react';
import { PDFDocument } from 'pdf-lib';
import { auth, db, provider, storage, functions } from './firebase';
import { Badge, Button, Card, Empty, Field } from './components.jsx';
import {
  downloadBytes, downloadText, emailKey, fmtDate, normalizeEmail, parseEmails,
  sha256Bytes, sha256File, signatureRequestId, statusFor
} from './utils.js';

const MIN_SIGNATURE_FIELD_W = 0.28;
const MIN_SIGNATURE_FIELD_H = 0.075;
const MAX_SIGNATURE_FIELD_VISUAL_W = 0.32;
const MAX_SIGNATURE_FIELD_VISUAL_H = 0.095;

const ACCEPTANCE_TEXT = 'Declaro que revisé el documento indicado, acepto firmarlo electrónicamente, y entiendo que esta acción registra mi identidad autenticada con la cuenta indicada, fecha, evidencia técnica y vinculación al hash del documento.';

function getRouteParams() {
  const search = new URLSearchParams(window.location.search);
  let sign = search.get('sign') || '';
  let mobileSign = search.get('mobileSign') || '';
  let mobileCapture = search.get('mobileCapture') || '';
  let captureSession = search.get('captureSession') || '';
  const rawHash = (window.location.hash || '').replace(/^#\/?/, '');
  if (rawHash) {
    const hashQueryIndex = rawHash.indexOf('?');
    const hashPath = hashQueryIndex >= 0 ? rawHash.slice(0, hashQueryIndex) : rawHash;
    const hashQuery = hashQueryIndex >= 0 ? rawHash.slice(hashQueryIndex + 1) : '';
    const hashParams = new URLSearchParams(hashQuery);
    sign = sign || hashParams.get('sign') || '';
    mobileSign = mobileSign || hashParams.get('mobileSign') || '';
    mobileCapture = mobileCapture || hashParams.get('mobileCapture') || '';
    captureSession = captureSession || hashParams.get('captureSession') || '';
    const parts = hashPath.split('/').filter(Boolean);
    if (!sign && parts[0] === 'sign' && parts[1]) sign = decodeURIComponent(parts[1]);
    if (!mobileSign && (parts[0] === 'mobileSign' || parts[0] === 'mobile-sign') && parts[1]) mobileSign = decodeURIComponent(parts[1]);
    if (!mobileCapture && (parts[0] === 'mobileCapture' || parts[0] === 'mobile-capture') && parts[1]) mobileCapture = decodeURIComponent(parts[1]);
    if (!captureSession && (parts[0] === 'mobileCapture' || parts[0] === 'mobile-capture') && parts[2]) captureSession = decodeURIComponent(parts[2]);
  }
  return { sign, mobileSign, mobileCapture, captureSession, project:/^[A-Za-z0-9_-]{6,160}$/.test(search.get('project')||'')?search.get('project'):'' };
}

function publicAppUrl() {
  const configured = import.meta.env.VITE_PUBLIC_APP_URL || '';
  const fallback = new URL(import.meta.env.BASE_URL || '/', window.location.origin).toString();
  const raw = configured || fallback;
  return raw.endsWith('/') ? raw : `${raw}/`;
}

function buildAppHashLink(kind, requestId, extraSegment = '') {
  const url = new URL(publicAppUrl());
  const extra = extraSegment ? `/${encodeURIComponent(extraSegment)}` : '';
  url.hash = `/${kind}/${encodeURIComponent(requestId)}${extra}`;
  return url.toString();
}

function useAuth() {
  const [user, setUser] = useState(null);
  const [loading, setLoading] = useState(true);
  useEffect(() => onAuthStateChanged(auth, async (u) => {
    setUser(u);
    setLoading(false);
    if (u?.emailVerified) {
      await setDoc(doc(db, 'users', u.uid), {
        uid: u.uid,
        email: normalizeEmail(u.email),
        displayName: u.displayName || '',
        photoURL: u.photoURL || '',
        lastLoginAt: serverTimestamp(),
      }, { merge: true });
    }
  }), []);
  return { user, loading };
}

function useAdmin(user) {
  const [isAdmin, setIsAdmin] = useState(false);
  const [loadingAdmin, setLoadingAdmin] = useState(true);

  useEffect(() => {
    if (!user?.emailVerified) {
      setIsAdmin(false);
      setLoadingAdmin(false);
      return;
    }
    setLoadingAdmin(true);
    return onSnapshot(doc(db, 'admins', user.uid), (snap) => {
      setIsAdmin(snap.exists());
      setLoadingAdmin(false);
    }, () => {
      setIsAdmin(false);
      setLoadingAdmin(false);
    });
  }, [user]);

  return { isAdmin, loadingAdmin };
}

export default function App() {
  const { user, loading } = useAuth();
  const { isAdmin, loadingAdmin } = useAdmin(user);
  const [projects, setProjects] = useState([]);
  const [selectedProjectId, setSelectedProjectId] = useState(()=>getRouteParams().project);
  const [documents, setDocuments] = useState([]);
  const [requests, setRequests] = useState(null);
  const requestAccount = user?.emailVerified ? `${user.uid}:${normalizeEmail(user.email)}` : '';
  const currentRequests = requests?.account === requestAccount ? requests : null;
  const pending = currentRequests?.items || [];
  const [signaturesByDoc, setSignaturesByDoc] = useState({});
  const [directRequestId, setDirectRequestId] = useState(() => getRouteParams().sign);
  const [mobileRequestId, setMobileRequestId] = useState(() => getRouteParams().mobileSign);
  const [mobileCaptureRequestId, setMobileCaptureRequestId] = useState(() => getRouteParams().mobileCapture);
  const [captureSessionId, setCaptureSessionId] = useState(() => getRouteParams().captureSession);
  const [focusedRequestId, setFocusedRequestId] = useState('');
  const [activeView, setActiveView] = useState(()=>getRouteParams().project?'projects':'overview');
  const [mobileNavOpen, setMobileNavOpen] = useState(false);

  useEffect(() => {
    const onPop = () => {
      const params = getRouteParams();
      setDirectRequestId(params.sign);
      setMobileRequestId(params.mobileSign);
      setMobileCaptureRequestId(params.mobileCapture);
      setCaptureSessionId(params.captureSession);
    };
    window.addEventListener('popstate', onPop);
    window.addEventListener('hashchange', onPop);
    return () => {
      window.removeEventListener('popstate', onPop);
      window.removeEventListener('hashchange', onPop);
    };
  }, []);

  useEffect(() => {
    if (!user?.emailVerified || loadingAdmin) return;
    setProjects([]);
    if (isAdmin) {
      return onSnapshot(collection(db, 'projects'), (snap) => {
        setProjects(snap.docs
          .map((projectDoc) => ({ id: projectDoc.id, ...projectDoc.data() }))
          .filter(p=>p.id!=='goat_portal_declarations')
          .sort((a, b) => (b.createdAt?.seconds || 0) - (a.createdAt?.seconds || 0)));
      }, (err) => console.warn('No se pudieron cargar todos los proyectos:', err.message));
    }
    const ownedQ = query(collection(db, 'projects'), where('ownerUid', '==', user.uid));
    const sharedQ = query(collection(db, 'projects'), where('collaboratorEmails', 'array-contains', normalizeEmail(user.email)));
    const cache = new Map();
    const publish = () => setProjects([...cache.values()].sort((a, b) => (b.createdAt?.seconds || 0) - (a.createdAt?.seconds || 0)));
    const onErr = (err) => console.warn('No se pudieron cargar proyectos:', err.message);
    const unsubOwned = onSnapshot(ownedQ, (snap) => { snap.docs.forEach((d) => cache.set(d.id, { id: d.id, ...d.data() })); publish(); }, onErr);
    const unsubShared = onSnapshot(sharedQ, (snap) => { snap.docs.forEach((d) => cache.set(d.id, { id: d.id, ...d.data() })); publish(); }, onErr);
    return () => { unsubOwned(); unsubShared(); };
  }, [user, isAdmin, loadingAdmin]);

  useEffect(() => {
    if (!requestAccount) { setRequests(null); return; }
    const q = query(collection(db, 'signatureRequests'), where('signerEmail', '==', normalizeEmail(user.email)));
    return onSnapshot(q, { includeMetadataChanges: true }, (snap) => {
      if (snap.metadata.fromCache) return;
      setRequests({ account: requestAccount, items: snap.docs.map((d) => ({ id: d.id, ...d.data() }))
        .sort((a, b) => (b.createdAt?.seconds || 0) - (a.createdAt?.seconds || 0)) });
    }, () => setRequests({ account: requestAccount, error: true }));
  }, [requestAccount]);

  useEffect(() => {
    setDocuments([]);
    if (!selectedProjectId || !requestAccount) { setDocuments([]); return; }
    const q = query(collection(db, 'projects', selectedProjectId, 'documents'), orderBy('createdAt', 'desc'));
    return onSnapshot(q, (snap) => setDocuments(snap.docs.map((d) => ({ id: d.id, projectId: selectedProjectId, ...d.data() }))),
      (err) => console.warn('No se pudieron cargar documentos:', err.message));
  }, [selectedProjectId,requestAccount]);

  // A batch adds documents gradually. Keep subscriptions for unchanged documents.
  const subscriptions = useRef(new Map());
  useEffect(() => {
    const cache = subscriptions.current;
    setSignaturesByDoc({});
    return () => { cache.forEach(stop=>stop());cache.clear() };
  },[requestAccount,selectedProjectId]);
  useEffect(() => {
    const wanted = new Set(documents.filter(d=>d.projectId===selectedProjectId && !d.isTemplate &&
      (!d.templateId || d.signatureLocked)).map(d=>d.id));
    const cache = subscriptions.current;
    for(const [id,stop] of cache) if(!wanted.has(id)){stop();cache.delete(id)}
    for(const id of wanted) if(!cache.has(id)){
      cache.set(id,onSnapshot(collection(db,'projects',selectedProjectId,'documents',id,'signatures'),snap=>{
        setSignaturesByDoc(prev=>({...prev,[id]:snap.docs.map(x=>({id:x.id,...x.data()}))}));
      },err=>console.warn('No se pudieron cargar firmas:',err.message)));
    }
  },[documents,selectedProjectId]);

  useEffect(() => {
    if (projects.length && !projects.some((project) => project.id === selectedProjectId)) {
      setSelectedProjectId(projects[0].id);
    }
  }, [projects, selectedProjectId]);

  const selectedProject = projects.find((p) => p.id === selectedProjectId);
  const canManageApp = isAdmin;
  const isSignerOnly = !canManageApp && projects.length === 0;

  const roleLabel = canManageApp ? 'Administrador' : projects.length ? 'Colaborador' : 'Firmante';
  const pageTitles = {
    overview: ['Resumen', 'Todo lo importante, en un solo lugar.'],
    projects: ['Proyectos', 'Documentos, participantes y evidencia por proyecto.'],
    signatures: ['Mis firmas', 'Revisá tus solicitudes y completá las pendientes.'],
  };
  const [pageTitle, pageDescription] = pageTitles[activeView] || pageTitles.overview;
  const completedDocuments = documents.filter((item) => statusFor(item, signaturesByDoc[item.id] || []) === 'Completo').length;

  if (loading || loadingAdmin) return <LoadingScreen />;
  if (!user) return <Login />;
  if(!user.emailVerified) return <main className="appShell"><Card><h1>Verificá tu correo</h1><p>{user.email}</p><Button onClick={async()=>{try{await sendEmailVerification(user);alert('Enlace enviado. Revisá tu correo.');}catch{alert('No pudimos enviar el enlace. Probá más tarde.');}}}>Enviar enlace de verificación</Button><Button onClick={async()=>{await user.reload();await user.getIdToken(true);window.location.reload();}}>Ya lo verifiqué</Button><Button onClick={()=>signOut(auth)}>Cerrar sesión</Button></Card></main>;
  const linkedRequestId = mobileCaptureRequestId || mobileRequestId || directRequestId;
  const linkedRequest = linkedRequestId && pending.find(item => item.id === linkedRequestId);
  if (linkedRequestId && !linkedRequest) {
    return <main className="mobileSignShell"><Card className="mobileSignCard"><ShieldCheck size={38}/><h1>GB Sign</h1>
      <p>{!currentRequests ? 'Buscando tu solicitud de firma…' : currentRequests.error
        ? 'No pudimos comprobar el acceso. Recargá la página para intentar de nuevo.'
        : `No encontramos esta solicitud para ${normalizeEmail(user.email)}. Ingresá con el correo al que se asignó la firma.`}</p>
      {currentRequests && !currentRequests.error && <Button variant="ghost" onClick={() => signOut(auth)}><LogOut size={16}/> Cambiar cuenta</Button>}
    </Card></main>;
  }
  if (mobileCaptureRequestId) return <MobileCaptureRoute request={linkedRequest} sessionId={captureSessionId} user={user} />;
  if (mobileRequestId) return <main className="mobileSignShell fullMobile"><MobileFullSigningRoom key={requestAccount + mobileRequestId} request={linkedRequest} user={user} /></main>;

  const focusedRequest = pending.find((item) => item.id === (focusedRequestId || directRequestId));
  if (focusedRequest) return <FocusedSignerPage key={requestAccount + focusedRequest.id} request={focusedRequest} user={user} roleLabel={roleLabel} onClose={() => { setFocusedRequestId(''); if (directRequestId) setDirectRequestId(''); }} />;

  return (
    <main className="appShell">
      <aside className={`sidebar ${mobileNavOpen ? 'open' : ''}`}>
        <div className="sidebarTop">
          <AppBrand />
          <button className="navClose" type="button" onClick={() => setMobileNavOpen(false)} aria-label="Cerrar menú"><X size={20}/></button>
        </div>
        <nav className="mainNav" aria-label="Navegación principal">
          {!isSignerOnly && <NavButton active={activeView === 'overview'} onClick={() => { setActiveView('overview'); setMobileNavOpen(false); }} icon={<LayoutDashboard size={19}/>}>Resumen</NavButton>}
          {!isSignerOnly && <NavButton active={activeView === 'projects'} onClick={() => { setActiveView('projects'); setMobileNavOpen(false); }} icon={<FolderKanban size={19}/>}>Proyectos <span className="navCount">{projects.length}</span></NavButton>}
          <NavButton active={activeView === 'signatures' || isSignerOnly} onClick={() => { setActiveView('signatures'); setMobileNavOpen(false); }} icon={<FileCheck2 size={19}/>}>Mis firmas <span className="navCount">{pending.length}</span></NavButton>
        </nav>
        <div className="sidebarNote">
          <ShieldCheck size={18}/>
          <div><strong>Firma con evidencia</strong><span>Identidad, consentimiento, fecha y hash protegidos.</span></div>
        </div>
        <span className="sidebarFooter">GB Films · Documento seguro</span>
      </aside>

      {mobileNavOpen && <button type="button" className="sidebarBackdrop" onClick={() => setMobileNavOpen(false)} aria-label="Cerrar menú"/>}

      <section className="appMain">
        <header className="topbar">
          <div className="topbarTitle">
            <button className="menuButton" type="button" onClick={() => setMobileNavOpen(true)} aria-label="Abrir menú"><Menu size={21}/></button>
            <div><span className="eyebrow">{pageTitle}</span><p>{pageDescription}</p></div>
          </div>
          <UserBox user={user} roleLabel={roleLabel} />
        </header>

        <div className="pageContent">
          {isSignerOnly && <SignerWelcome user={user} />}

          {!isSignerOnly && activeView === 'overview' && <>
            <section className="welcomePanel">
              <div>
                <span className="eyebrow">Centro de actividad</span>
                <h1>Hola, {user.displayName?.split(' ')[0] || 'bienvenido'}.</h1>
                <p>Seguimiento simple para que cada contrato llegue a firma y quede respaldado.</p>
              </div>
              <Button type="button" onClick={() => setActiveView('projects')}><Plus size={18}/> Nuevo documento</Button>
            </section>

            <section className="statsGrid" aria-label="Resumen de actividad">
              <StatCard label={canManageApp ? 'Proyectos visibles' : 'Proyectos'} value={projects.length} detail={canManageApp ? 'Acceso administrativo total' : 'Propios y compartidos'} icon={<FolderKanban size={19}/>}/>
              <StatCard label="Solicitudes asignadas" value={pending.length} detail="Documentos vinculados a tu mail" icon={<FileSignature size={19}/>}/>
              <StatCard label="Completados en proyecto" value={`${completedDocuments}/${documents.filter(d=>d.signerEmails?.length).length}`} detail={selectedProject?.name || 'Seleccioná un proyecto'} icon={<CheckCircle2 size={19}/>}/>
            </section>

            <section className="dashboardGrid">
              <Card className="dashboardCard">
                <div className="cardHead">
                  <div><span className="eyebrow">Espacios de trabajo</span><h2>Proyectos recientes</h2></div>
                  <button className="textAction" type="button" onClick={() => setActiveView('projects')}>Ver todos <ArrowRight size={15}/></button>
                </div>
                <ProjectList projects={projects.slice(0, 4)} selectedProjectId={selectedProjectId} onSelect={(id) => { setSelectedProjectId(id); setActiveView('projects'); }}/>
              </Card>
              <Card className="dashboardCard">
                <div className="cardHead">
                  <div><span className="eyebrow">Tu bandeja</span><h2>Firmas asignadas</h2></div>
                  <button className="textAction" type="button" onClick={() => setActiveView('signatures')}>Ver todas <ArrowRight size={15}/></button>
                </div>
                <PendingList requests={pending.slice(0, 3)} inbox={currentRequests} user={user} onFocus={setFocusedRequestId}/>
              </Card>
            </section>
          </>}

          {!isSignerOnly && activeView === 'projects' && <>
            <section className="pageHeading">
              <div><span className="eyebrow">Gestión interna</span><h1>Proyectos</h1><p>Organizá documentos, firmantes y evidencia sin perder el contexto.</p></div>
            </section>
            <Card className="projectDirectory">
              <div className="cardHead"><div><h2>Todos los proyectos</h2><p className="muted">{canManageApp ? 'Como administrador podés ver y gestionar todos los espacios.' : 'Proyectos propios y compartidos con vos.'}</p></div><FolderPlus size={22}/></div>
              {canManageApp && <CreateProject onCreated={(id) => { setSelectedProjectId(id); }}/>}
              <ProjectList projects={projects} selectedProjectId={selectedProjectId} onSelect={setSelectedProjectId}/>
            </Card>
            {selectedProject && <ProjectPanel key={selectedProject.id} project={selectedProject} documents={documents} signaturesByDoc={signaturesByDoc} user={user} isAdmin={isAdmin} onProjectDeleted={() => setSelectedProjectId('')}/>}
          </>}

          {(activeView === 'signatures' || isSignerOnly) && <>
            {!isSignerOnly && <section className="pageHeading"><div><span className="eyebrow">Bandeja personal</span><h1>Mis firmas</h1><p>Cada solicitud asociada a tu cuenta verificada, con su estado y descargas.</p></div></section>}
            <Card className="signatureInbox">
              <div className="cardHead"><div><h2>Documentos asignados</h2><p className="muted">{pending.length ? `${pending.length} ${pending.length === 1 ? 'solicitud' : 'solicitudes'} en total` : 'Tu bandeja está al día'}</p></div><FileSignature size={22}/></div>
              <PendingList requests={pending} inbox={currentRequests} user={user} onFocus={setFocusedRequestId}/>
            </Card>
          </>}
        </div>
      </section>
    </main>
  );
}

function LoadingScreen() {
  return <main className="loadingScreen"><div className="loadingMark"><ShieldCheck size={28}/></div><div className="loadingBar"><span/></div><p>Preparando tu espacio seguro</p></main>;
}

function AppBrand() {
  return <div className="brand"><span className="brandMark"><FileSignature size={20}/></span><span><strong>GB Sign</strong><small>Firma electrónica</small></span></div>;
}

function NavButton({ active, onClick, icon, children }) {
  return <button type="button" className={`navButton ${active ? 'active' : ''}`} onClick={onClick}>{icon}<span>{children}</span></button>;
}

function StatCard({ label, value, detail, icon }) {
  return <Card className="statCard"><div className="statIcon">{icon}</div><div><span>{label}</span><strong>{value}</strong><small>{detail}</small></div></Card>;
}

function ProjectList({ projects, selectedProjectId, onSelect }) {
  if (!projects.length) return <Empty title="Todavía no hay proyectos">Creá el primero para empezar a organizar documentos y firmas.</Empty>;
  return <div className="projectList">{projects.map((project) => <button key={project.id} type="button" className={`projectItem ${project.id === selectedProjectId ? 'active' : ''}`} onClick={() => onSelect(project.id)}>
    <span className="projectGlyph"><FolderKanban size={18}/></span>
    <span className="projectMeta"><strong>{project.name}</strong><small>{project.client || 'Sin cliente'} · {fmtDate(project.createdAt)}</small></span>
    <ArrowRight size={16}/>
  </button>)}</div>;
}

function PendingList({ requests, inbox, user, onFocus }) {
  if (!inbox) return <p className="muted">Cargando tus solicitudes…</p>;
  if (inbox.error) return <p role="alert">No pudimos cargar tus solicitudes. Recargá la página para intentar de nuevo.</p>;
  return <div className="list pendingList">
    {requests.map((request) => <PendingDoc key={request.id} request={request} user={user} onFocus={onFocus}/>)}
    {!requests.length && <Empty title="No tenés firmas pendientes">Las solicitudes nuevas vinculadas a este correo van a aparecer acá.</Empty>}
  </div>;
}

function SignerWelcome({ user }) {
  return <section className="signerWelcome"><span className="welcomeIcon"><FileCheck2 size={24}/></span><div><span className="eyebrow">Portal de firmante</span><h1>Tu bandeja de documentos</h1><p>Ingresaste como <strong>{normalizeEmail(user.email)}</strong>. Sólo vas a ver documentos asignados a esta cuenta.</p></div></section>;
}

function Login() {
  const [loginError,setLoginError]=useState(''),[connecting,setConnecting]=useState(false);
  async function login(){setConnecting(true);setLoginError('');try{await signInWithPopup(auth,provider);}catch(e){setLoginError(e.code==='auth/operation-not-allowed'?'El ingreso con Google no está habilitado. Contactá a administración.':'No pudimos completar el ingreso con Google. Revisá la ventana de acceso y volvé a intentar.');}finally{setConnecting(false);}}
  const { sign: directRequestId, mobileSign: mobileRequestId, mobileCapture: mobileCaptureRequestId } = getRouteParams();
  return <main className="login">
    <section className="loginFrame">
      <div className="loginStory">
        <AppBrand />
        <div className="loginHeadline"><span className="eyebrow">Contratos, sin fricción</span><h1>Firmas claras.<br/>Evidencia sólida.</h1><p>Un espacio simple para revisar, firmar y conservar cada documento entre las partes.</p></div>
        <div className="trustList">
          <span><CheckCircle2 size={17}/> Identidad vinculada a tu cuenta</span>
          <span><CheckCircle2 size={17}/> Documento protegido por hash</span>
          <span><CheckCircle2 size={17}/> Certificado de evidencia descargable</span>
        </div>
        <small className="loginLegal">Firma electrónica con evidencia técnica · GB Films</small>
      </div>
      <div className="loginAccess">
        <Card className="loginCard">
          <span className="accessIcon"><LockKeyhole size={22}/></span>
          <div><span className="eyebrow">Acceso seguro</span><h2>Entrá a tu cuenta</h2><p>Usá el mismo correo con el que recibiste la invitación o administrás proyectos.</p></div>
          {(directRequestId || mobileRequestId || mobileCaptureRequestId) && <div className="directLoginNotice"><strong>{mobileCaptureRequestId ? 'Firma iniciada desde el celular' : mobileRequestId ? 'Solicitud móvil detectada' : 'Tenés un documento esperando'}</strong><span>Al ingresar vas a continuar directamente con esta solicitud.</span></div>}
          <Button className="googleButton" disabled={connecting} onClick={login}><span className="googleG">G</span> Continuar con Google <ArrowRight size={17}/></Button>
          {loginError&&<p role="alert" className="muted">{loginError}</p>}<p className="privacyNote"><ShieldCheck size={15}/> Sólo mostramos información vinculada a tu cuenta.</p>
        </Card>
      </div>
    </section>
  </main>;
}


function UserBox({ user, roleLabel }) {
  const [open, setOpen] = useState(false);
  async function copyUid() {
    await navigator.clipboard?.writeText(user.uid);
  }
  return <div className="userboxWrap">
    <button type="button" className="userbox userboxButton" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
      {user.photoURL ? <img src={user.photoURL} alt="" /> : <UserCircle size={30}/>} 
      <span className="userboxIdentity"><strong>{user.displayName || 'Usuario'}</strong><small>{roleLabel}</small></span>
      <ChevronDown size={15}/>
    </button>
    {open && <div className="userMenu">
      <strong>{user.displayName || 'Usuario'}</strong>
      <small>{normalizeEmail(user.email)}</small>
      <div className="copyline slim"><code>{user.uid}</code><Button variant="ghost" type="button" onClick={copyUid}><ClipboardCopy size={15}/> Copiar UID</Button></div>
      <Button variant="ghost" type="button" onClick={() => signOut(auth)}><LogOut size={16}/> Salir</Button>
    </div>}
  </div>;
}

function FocusedSignerPage({ request, user, roleLabel, onClose }) {
  return <main className="signFocusShell">
    <header className="signFocusHeader">
      <div>
        <h1>Firmar documento</h1>
        <p>{request.title || request.fileName}</p>
      </div>
      <div className="signFocusHeaderActions">
        <UserBox user={user} roleLabel={roleLabel} />
        <Button variant="ghost" type="button" onClick={onClose}>Volver</Button>
      </div>
    </header>
    <section className="signFocusContent">
      <PendingDoc request={request} user={user} directOpen focusMode />
    </section>
  </main>;
}

function SignerOnlyNotice({ user }) {
  async function copyUid() {
    await navigator.clipboard?.writeText(user.uid);
  }
  return <Card className="notice">
    <div className="cardHead"><h2>Acceso de firmante</h2><LockKeyhole size={22}/></div>
    <p>Este usuario no tiene permisos internos. Solo puede ver y firmar documentos solicitados para <strong>{normalizeEmail(user.email)}</strong>.</p>
    <small>UID de este usuario, solo para configurar administradores internos si hiciera falta:</small>
    <div className="copyline"><code>{user.uid}</code><Button variant="ghost" onClick={copyUid}><ClipboardCopy size={15}/> Copiar UID</Button></div>
  </Card>;
}

function CreateProject({ onCreated }) {
  const [name, setName] = useState('');
  const [client, setClient] = useState('');
  async function submit(e) {
    e.preventDefault();
    if (!name.trim()) return;
    const user = auth.currentUser;
    const refDoc = await addDoc(collection(db, 'projects'), {
      name: name.trim(), client: client.trim(), ownerUid: user.uid, ownerEmail: normalizeEmail(user.email), collaboratorEmails: [], createdAt: serverTimestamp(), updatedAt: serverTimestamp()
    });
    await setDoc(doc(db, 'projects', refDoc.id, 'members', user.uid), { uid: user.uid, email: normalizeEmail(user.email), role: 'owner', createdAt: serverTimestamp() });
    setName(''); setClient(''); onCreated(refDoc.id);
  }
  return <form className="inlineForm" onSubmit={submit}><input placeholder="Nombre del proyecto" value={name} onChange={(e)=>setName(e.target.value)}/><input placeholder="Cliente / marca" value={client} onChange={(e)=>setClient(e.target.value)}/><Button>Crear</Button></form>;
}

function ProjectPanel({ project, documents, signaturesByDoc, user, isAdmin, onProjectDeleted }) {
  const isOwner = project.ownerUid === user.uid;
  const canManageMembers = (isAdmin || isOwner) && !project.portalManaged;
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [uploadOpen, setUploadOpen] = useState(false);
  const [deletingProject, setDeletingProject] = useState(false);
  const contracts = documents.filter(d=>d.signerEmails?.length).length;
  const completeCount = documents.filter((item) => statusFor(item, signaturesByDoc[item.id] || []) === 'Completo').length;

  async function deleteProject() {
    if (!isAdmin) return;
    const ok = window.confirm(`¿Borrar el proyecto "${project.name}"? Se eliminarán documentos, solicitudes, firmas y archivos asociados. Esta acción no se puede deshacer.`);
    if (!ok) return;
    setDeletingProject(true);
    try {
      const fn = httpsCallable(functions, 'deleteProject');
      await fn({ projectId: project.id });
      onProjectDeleted?.();
    } catch (err) {
      console.error(err);
      alert(err?.message || 'No se pudo borrar el proyecto.');
    } finally {
      setDeletingProject(false);
    }
  }

  return <section className="project">
    <div className="projectOverview">
      <div className="projectIdentity"><span className="projectHeroIcon"><FolderKanban size={23}/></span><div><span className="eyebrow">Proyecto activo</span><h2>{project.name}</h2><p>{project.client || 'Proyecto interno'} · {contracts} {contracts===1?'contrato':'contratos'} · {completeCount} completos</p></div></div>
      <div className="actions">
        <Button type="button" onClick={() => setUploadOpen((value) => !value)}><Plus size={16}/>{uploadOpen ? 'Cerrar carga' : 'Nuevo documento'}</Button>
        <Button variant="ghost" type="button" onClick={() => setSettingsOpen((value) => !value)}><Settings size={16}/> Configuración</Button>
      </div>
    </div>

    {settingsOpen && <Card className="settingsCard">
      <div className="cardHead"><div><span className="eyebrow">Accesos</span><h3>Equipo del proyecto</h3></div><Button variant="ghost" type="button" onClick={() => setSettingsOpen(false)}>Cerrar</Button></div>
      {project.portalManaged&&<p className="muted">Los accesos a este proyecto se administran desde GOAT.</p>}<Members project={project} currentUser={user} canManage={canManageMembers}/>
      {isAdmin && !project.portalManaged && <div className="dangerZone"><div><strong>Eliminar proyecto</strong><small>Borra documentos, solicitudes, firmas y archivos asociados.</small></div><Button variant="danger" type="button" onClick={deleteProject} disabled={deletingProject}><Trash2 size={16}/>{deletingProject ? 'Borrando...' : 'Borrar proyecto'}</Button></div>}
    </Card>}

    {uploadOpen && <Card className="uploadCard"><div className="cardHead"><div><span className="eyebrow">Nueva solicitud</span><h3>Cargar documento</h3><p className="muted">Definí los firmantes y marcá el lugar exacto de cada firma.</p></div><Upload size={22}/></div><UploadDocument project={project}/></Card>}
    <Card className="documentsCard"><div className="cardHead"><div><span className="eyebrow">Archivo del proyecto</span><h3>Documentos</h3></div><Badge tone={completeCount === contracts && contracts ? 'good' : 'neutral'}>{completeCount}/{contracts} completos</Badge></div><div className="table">
      <div className="tr th"><span>Documento</span><span>Firmantes externos</span><span>Estado</span><span>Acciones</span></div>
      {[...documents.filter(d=>d.isTemplate), ...documents.filter(d=>!d.isTemplate)].map((d) => d.isTemplate ? <TemplateRow key={d.id} project={project} docu={d}/> : <DocumentRow key={d.id} project={project} docu={d} signatures={signaturesByDoc[d.id] || []} isAdmin={isAdmin}/>) }
    </div>{!documents.length && <Empty title="Este proyecto todavía está vacío">Usá “Nuevo documento” para cargar el contrato y solicitar las firmas.</Empty>}</Card>
  </section>;
}

function writeSignatureRequests(batch, project, docu, editingFields = false) {
  const signerEmails = docu.signerEmails || [];
  signerEmails.forEach((signerEmail) => {
    const normalized = normalizeEmail(signerEmail);
    const requestRef = doc(db, 'signatureRequests', signatureRequestId(project.id, docu.id, normalized));
    const signatureFields = (docu.signatureFields || []).filter((f) => normalizeEmail(f.signerEmail) === normalized);
    if (editingFields) {
      batch.update(requestRef, { signatureFields, updatedAt: serverTimestamp() });
      return;
    }
    batch.set(requestRef, {
      projectId: project.id,
      projectName: project.name || '',
      projectClient: project.client || '',
      docId: docu.id,
      title: docu.title,
      fileName: docu.fileName,
      contentType: docu.contentType || '',
      storagePath: docu.storagePath || '',
      sha256: docu.sha256,
      signerEmail: normalized,
      allSignerEmails: signerEmails.map(normalizeEmail),
      signatureFields,
      status: 'pending',
      requestedByUid: auth.currentUser.uid,
      requestedByEmail: normalizeEmail(auth.currentUser.email),
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  });
}

function UploadDocument({ project }) {
  const [title, setTitle] = useState('');
  const [emails, setEmails] = useState('');
  const [file, setFile] = useState(null);
  const [signatureFields, setSignatureFields] = useState([]);
  const [busy, setBusy] = useState(false);
  const [isTemplate,setTemplate] = useState(false);
  const signerEmails = useMemo(() => isTemplate ? [SLOT] : parseEmails(emails), [emails,isTemplate]);
  const fileUrl = useObjectUrl(file);

  useEffect(() => {
    setSignatureFields((prev) => prev.filter((f) => signerEmails.includes(normalizeEmail(f.signerEmail))));
  }, [signerEmails.join('|')]);

  async function submit(e) {
    e.preventDefault();
    if (!file || !title.trim()) return;
    setBusy(true);
    try {
      if (!isTemplate && (!signerEmails.every(validEmail) || new Set(signerEmails.map(emailKey)).size !== signerEmails.length))
        throw Error('Revisá los correos. Cada persona necesita un correo válido y distinto.');
      if (file.size >= 50*1024*1024 || file.name.length > 255 || title.trim().length > 500 || signerEmails.length > 100)
        throw Error('Usá un PDF menor de 50 MB, un nombre de hasta 255 caracteres, título de hasta 500 y hasta 100 firmantes.');
      const pdf = await PDFDocument.load(await file.arrayBuffer()).catch(()=>{throw Error('Elegí un PDF sin contraseña.')});
      if (signerEmails.length) checkLayout(signatureFields,signerEmails,pdf.getPageCount());
      checkPages(pdf,signatureFields);
      const hash = await sha256File(file);
      const initialSignatureStatus = (isTemplate ? [] : signerEmails).map((email) => ({
        email: normalizeEmail(email),
        status: 'pending',
        displayName: '',
        signedAtIso: '',
      }));
      const docRef = await addDoc(collection(db, 'projects', project.id, 'documents'), {
        title: title.trim(), fileName: file.name, contentType: 'application/pdf', size: file.size,
        sha256: hash, isTemplate, signerEmails:isTemplate ? [] : signerEmails, signatureFields, signatureStatus: initialSignatureStatus, uploadedByUid: auth.currentUser.uid, uploadedByEmail: normalizeEmail(auth.currentUser.email),
        createdAt: serverTimestamp(), updatedAt: serverTimestamp()
      });
      const storagePath = `projects/${project.id}/documents/${docRef.id}/${file.name}`;
      await uploadBytes(ref(storage, storagePath), file, { contentType: 'application/pdf', customMetadata: { projectId: project.id, docId: docRef.id, sha256: hash } });
      const docPayload = { id: docRef.id, projectId: project.id, title: title.trim(), fileName: file.name, contentType: 'application/pdf', storagePath, sha256: hash, signerEmails, signatureFields };
      const batch = writeBatch(db);
      batch.update(docRef, { storagePath, updatedAt: serverTimestamp() });
      if (!isTemplate) writeSignatureRequests(batch, project, docPayload);
      await batch.commit();
      e.target.reset();
      setTitle(''); setEmails(''); setFile(null); setSignatureFields([]);
    } catch (err) {
      alert(err?.message || 'No pudimos preparar las solicitudes de firma.');
    } finally { setBusy(false); }
  }

  return <form className="stack" onSubmit={submit}>
    <Field label="Título"><input value={title} onChange={(e)=>setTitle(e.target.value)} placeholder="Ej: Cesión de imagen - Actor"/></Field>
    <Field label="Formato">
      <select value={isTemplate?'copies':'shared'} onChange={e=>{setTemplate(e.target.value==='copies');setSignatureFields([])}}>
        <option value="shared">Un documento compartido</option>
        {!project.portalManaged && <option value="copies">Plantilla para copias privadas</option>}
      </select>
    </Field>
    {isTemplate ? <p>Prepará los campos una vez. Guardá la plantilla y elegí los correos en «Crear copias». Cada persona recibe su propio contrato en GB Sign.</p> :
    <Field label="Correos de firmantes externos" hint="Todos los firmantes verán el mismo documento y los datos firmados. Dejá este campo vacío para guardar el PDF sin pedir firmas."><textarea value={emails} onChange={(e)=>setEmails(e.target.value)} placeholder="persona@gmail.com, otra@empresa.com"/></Field>}
    <Field label="Archivo"><input type="file" accept="application/pdf,.pdf" onChange={(e)=>{setFile(e.target.files?.[0] || null); setSignatureFields([])}}/></Field>
    {file && signerEmails.length > 0 && <SignatureFieldDesigner fileUrl={fileUrl} fileName={file.name} contentType={file.type} signerEmails={signerEmails} fields={signatureFields} onChange={setSignatureFields}/>} 
    <Button disabled={busy||!file||!title.trim()}>{busy ? 'Subiendo...' : isTemplate ? 'Guardar plantilla' : signerEmails.length ? 'Cargar y solicitar firmas' : 'Guardar PDF sin pedir firmas'}</Button>
  </form>;
}

function TemplateRow({project,docu}) {
  const [open,setOpen] = useState(false);
  const [text,setText] = useState('');
  const [busy,setBusy] = useState(false);
  const [notice,setNotice] = useState('');
  const {url,error} = usePrivateDocumentPreview(open ? docu.storagePath : '',docu.sha256);
  const recipients = parseEmails(text);
  const ready = recipients.length > 0 && recipients.length <= 50 && recipients.every(validEmail);
  async function submit(){
    if (!ready || busy || !window.confirm('¿Preparar '+recipients.length+' copias privadas de «'+docu.title+'»? Las solicitudes quedarán disponibles en GB Sign.')) return;
    setBusy(true);
    setNotice('');
    try {
      const call = httpsCallable(functions,'generateDocumentArtifacts',{timeout:125000});
      const data = {created:[],existing:[],failed:[]};
      for (let i=0;i<recipients.length;i+=10) {
        setNotice('Preparando copias · '+i+' de '+recipients.length);
        const result = await call({action:'prepareTemplateCopies',projectId:project.id,templateId:docu.id,
          sha256:docu.sha256,layoutKey:layoutKey(docu.signatureFields),recipients:recipients.slice(i,i+10)});
        for(const key of Object.keys(data)) data[key].push(...result.data[key]);
      }
      setNotice('Nuevas copias: '+data.created.length+' · Ya existían: '+data.existing.length+
        (data.failed.length?' · Reintentá los '+data.failed.length+' correos pendientes.':' · Todo listo. Compartí los enlaces desde cada copia.'));
      setText(data.failed.join('\n'));
    } catch (e) { setNotice((e.message || 'Falló la preparación.')+' Podés reintentar la misma lista sin duplicar copias.') }
    finally {setBusy(false)}
  }
  return <>
    <div className="tr"><span><strong>{docu.title}</strong><small>{docu.fileName}</small></span><span>Una persona por copia</span>
      <span><Badge>Plantilla</Badge></span><Button type="button" disabled={!docu.storagePath||busy} onClick={()=>setOpen(!open)}>{open?'Cerrar':'Crear copias'}</Button></div>
    {open && <div className="editorRow stack">
      {url ? <DocumentSurface url={url} fileName={docu.fileName} contentType={docu.contentType} fields={docu.signatureFields} designer/> : <p>{error || 'Preparando vista previa…'}</p>}
      <Field label="Destinatarios" hint="Hasta 50 correos por vez. Cada persona ve solo su copia. Un correo repetido conserva la copia anterior.">
        <textarea disabled={busy} value={text} onChange={e=>setText(e.target.value)} placeholder="Un correo por línea o separados por comas"/>
      </Field>
      <div className="chips">{recipients.map(e=><Badge key={e} tone={validEmail(e)?'neutral':'warn'}>{e}</Badge>)}</div>
      <Button disabled={busy||!url||!ready} onClick={submit}>{busy?'Preparando…':'Solicitar firma en '+recipients.length+' copias privadas'}</Button>
      <p role="status">{notice}</p>
    </div>}
  </>;
}

function Members({ project, currentUser, canManage }) {
  const [members, setMembers] = useState([]);
  const [email, setEmail] = useState('');
  useEffect(() => onSnapshot(collection(db, 'projects', project.id, 'members'), (snap) => setMembers(snap.docs.map((d) => ({ id: d.id, ...d.data() }))),
    (err) => console.warn('No se pudieron cargar miembros:', err.message)), [project.id]);
  async function addMember(e) {
    e.preventDefault();
    const clean = normalizeEmail(email);
    if (!clean) return;
    const pseudoUid = `email_${emailKey(clean)}`;
    const nextEmails = [...new Set([...(project.collaboratorEmails || []), clean])];
    await updateDoc(doc(db, 'projects', project.id), { collaboratorEmails: nextEmails, updatedAt: serverTimestamp() });
    await setDoc(doc(db, 'projects', project.id, 'members', pseudoUid), { email: clean, role: 'collaborator', createdAt: serverTimestamp(), invitedBy: normalizeEmail(currentUser.email) });
    setEmail('');
  }
  return <div className="stack">
    {canManage ? <form className="inlineForm compact" onSubmit={addMember}><input placeholder="mail del colaborador interno" value={email} onChange={(e)=>setEmail(e.target.value)}/><Button>Agregar</Button></form> : <p className="muted">Solo el dueño del proyecto o un administrador puede agregar colaboradores internos.</p>}
    <div className="chips">{members.map((m)=><span className="chip" key={m.id}>{m.email} · {m.role}</span>)}</div>
    <small>Un colaborador interno puede ver el proyecto, cargar documentos y descargar archivos. Un firmante externo no debe cargarse acá.</small>
  </div>;
}

function DocumentRow({ project, docu, signatures, isAdmin }) {
  const [pdfBusy, setPdfBusy] = useState('');
  const [editFields, setEditFields] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [deletingDoc, setDeletingDoc] = useState(false);
  const tone = statusFor(docu, signatures) === 'Completo' ? 'good' : 'warn';
  const isPdf = (docu.contentType || '').includes('pdf') || /\.pdf$/i.test(docu.fileName || '');

  async function openFile() {
    const tab = window.open('about:blank','_blank');
    try {
      if (tab) tab.opener = null;
      const blob = await getBlob(ref(storage,docu.storagePath));
      if (!tab) {downloadBytes(docu.fileName,blob,blob.type);return}
      const url = URL.createObjectURL(blob);
      tab.location.replace(url);
      window.setTimeout(()=>URL.revokeObjectURL(url),120000);
    } catch { tab?.close(); alert('No pudimos abrir el original con esta cuenta.') }
  }

  function evidence() {
    const payload = {
      certificateType: 'GB Sign electronic signature evidence',
      generatedAt: new Date().toISOString(),
      generatedBy: normalizeEmail(auth.currentUser?.email || ''),
      project,
      document: docu,
      signatures,
    };
    downloadText(`evidencia-${safeFileName(docu.title)}.json`, JSON.stringify(payload, null, 2), 'application/json');
  }

  async function downloadSignedPdf() {
    if (!isPdf) { alert('La descarga de PDF firmado por ahora está disponible para documentos PDF.'); return; }
    if (!signatures.length) { alert('Todavía no hay firmas para estampar en el PDF.'); return; }
    setPdfBusy('signed');
    try {
      const path = await ensureServerArtifact('signed');
      await downloadStoragePath(path, `${safeFileName(docu.title)}-firmado-gb-sign.pdf`);
    } catch (err) {
      console.error(err);
      alert(`No se pudo descargar/generar el PDF firmado: ${err.message || err}`);
    } finally {
      setPdfBusy('');
    }
  }


  async function downloadCertificatePdf() {
    if (!signatures.length) { alert('Todavía no hay firmas para certificar.'); return; }
    setPdfBusy('certificate');
    try {
      const path = await ensureServerArtifact('certificate');
      await downloadStoragePath(path, `${safeFileName(docu.title)}-certificado-evidencia-gb-sign.pdf`);
    } catch (err) {
      console.error(err);
      alert(`No se pudo descargar/generar el certificado: ${err.message || err}`);
    } finally {
      setPdfBusy('');
    }
  }

  async function deleteDocument() {
    if (!isAdmin) return;
    const ok = window.confirm(`¿Borrar el documento "${docu.title}"? Se eliminarán archivo original, firmas, solicitudes y artefactos asociados. Esta acción no se puede deshacer.`);
    if (!ok) return;
    setDeletingDoc(true);
    try {
      const fn = httpsCallable(functions, 'deleteDocument');
      await fn({ projectId: project.id, docId: docu.id });
    } catch (err) {
      console.error(err);
      alert(err?.message || 'No se pudo borrar el documento.');
    } finally {
      setDeletingDoc(false);
    }
  }


  async function ensureServerArtifact(type) {
    return ensureServerArtifactForDoc(project.id, docu.id, docu, type);
  }


  return <>
    <div className="tr"><span data-label="Documento"><strong>{docu.title}</strong><small>{docu.fileName}<br/>Campos de firma: {(docu.signatureFields || []).length}</small></span><span data-label="Firmantes">{(docu.signerEmails || []).map((e)=><small key={e}>{e}</small>)}</span><span data-label="Estado"><Badge tone={tone}>{statusFor(docu, signatures)}</Badge></span><span className="actions adminActions" data-label="Acciones">
      <IconAction label="Ver original" onClick={openFile}><ExternalLink size={16}/></IconAction>
      <IconAction label="Links y QR" onClick={() => setShareOpen((v)=>!v)} active={shareOpen}><QrCode size={16}/></IconAction>
      <IconAction disabled={!!signatures.length||!!docu.templateId||docu.signatureLocked||docu.portalManaged} label="Campos de firma" onClick={() => setEditFields((v)=>!v)} active={editFields}><PenLine size={16}/></IconAction>
      <IconAction label={pdfBusy === 'signed' ? 'Generando PDF firmado...' : 'Descargar PDF firmado'} onClick={downloadSignedPdf} disabled={pdfBusy === 'signed'}><FileSignature size={16}/></IconAction>
      <IconAction label={pdfBusy === 'certificate' ? 'Generando certificado...' : 'Descargar certificado de evidencia'} onClick={downloadCertificatePdf} disabled={pdfBusy === 'certificate'}><ShieldCheck size={16}/></IconAction>
      <IconAction label="Descargar evidencia técnica JSON" onClick={evidence}><ClipboardCopy size={16}/></IconAction>
      {isAdmin && !signatures.length && !docu.signatureLocked && !docu.portalManaged && <IconAction danger label={deletingDoc ? 'Borrando documento...' : 'Borrar documento'} onClick={deleteDocument} disabled={deletingDoc}><Trash2 size={16}/></IconAction>}
    </span></div>
    {shareOpen && <SignatureSharePanel project={project} docu={docu}/>}
    {editFields && !docu.signatureLocked && !signatures.length && <EditSignatureFields project={project} docu={docu} onClose={() => setEditFields(false)}/>}
  </>;
}

function IconAction({ label, children, onClick, disabled = false, active = false, danger = false }) {
  return <button type="button" className={`iconAction ${active ? 'active' : ''} ${danger ? 'danger' : ''}`} title={label} aria-label={label} onClick={onClick} disabled={disabled}>
    {children}
    <span className="srOnly">{label}</span>
  </button>;
}

function SignatureSharePanel({ project, docu }) {
  const signerEmails = [...new Set((docu.signerEmails || []).map(normalizeEmail).filter(Boolean))];
  if (!signerEmails.length) return <div className="editorRow"><Card><p className="muted">Este documento no tiene firmantes externos asignados.</p></Card></div>;
  return <div className="editorRow"><Card className="sharePanel">
    <div className="cardHead"><h3>Compartir link directo de firma</h3><QrCode size={22}/></div>
    <p className="muted">Cada link es específico para un mail. El firmante entra, inicia sesión con esa cuenta y va directo al documento. El link abre directo el documento. El QR abre un flujo móvil completo para revisar y firmar desde el celular.</p>
    <div className="shareGrid">
      {signerEmails.map((email) => <SignatureShareRow key={email} project={project} docu={docu} email={email}/>) }
    </div>
  </Card></div>;
}

function SignatureShareRow({ project, docu, email }) {
  const [copied, setCopied] = useState(false);
  const [qrDataUrl, setQrDataUrl] = useState('');
  const requestId = signatureRequestId(project.id, docu.id, email);
  const link = signingLink(requestId);
  const qrLink = mobileSigningLink(requestId);
  const subject = `Firma solicitada: ${docu.title || docu.fileName || 'documento'}`;
  const body = `Hola,\n\nTe comparto el link directo para revisar y firmar el documento \"${docu.title || docu.fileName || 'documento'}\" en GB Sign.\n\nTenés que ingresar con este correo: ${email}\n\nLink de firma:\n${link}\n\nGracias.`;
  const mailto = `mailto:${encodeURIComponent(email)}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;

  useEffect(() => {
    let cancelled = false;
    QRCode.toDataURL(qrLink, { margin: 1, width: 180, errorCorrectionLevel: 'M' })
      .then((url) => { if (!cancelled) setQrDataUrl(url); })
      .catch((err) => console.warn('No se pudo generar QR:', err.message));
    return () => { cancelled = true; };
  }, [qrLink]);

  async function copyLink() {
    await navigator.clipboard?.writeText(link);
    setCopied(true);
    setTimeout(() => setCopied(false), 1400);
  }

  async function downloadQr() {
    if (!qrDataUrl) return;
    const res = await fetch(qrDataUrl);
    const blob = await res.blob();
    downloadBytes(`qr-firma-${safeFileName(docu.title)}-${emailKey(email)}.png`, blob, 'image/png');
  }

  return <div className="shareRow">
    <div className="shareInfo">
      <strong>{email}</strong>
      <input value={link} readOnly onFocus={(e) => e.currentTarget.select()}/>
      <div className="actions">
        <Button type="button" variant="ghost" onClick={copyLink}><ClipboardCopy size={16}/>{copied ? 'Copiado' : 'Copiar link'}</Button>
        <a className="btn ghost" href={mailto}><Mail size={16}/> Armar email</a>
        <a className="btn ghost" href={link} target="_blank" rel="noreferrer"><ExternalLink size={16}/> Abrir</a>
      </div>
    </div>
    <div className="qrBox">
      {qrDataUrl ? <img src={qrDataUrl} alt={`QR de firma para ${email}`}/> : <span>Generando QR...</span>}
      <Button type="button" variant="ghost" onClick={downloadQr} disabled={!qrDataUrl}><Download size={16}/> Descargar QR</Button>
    </div>
  </div>;
}

function signingLink(requestId) {
  return buildAppHashLink('sign', requestId);
}

function mobileSigningLink(requestId) {
  return buildAppHashLink('mobile-sign', requestId);
}

function mobileCaptureLink(requestId, sessionId) {
  return buildAppHashLink('mobile-capture', requestId, sessionId);
}

function signatureDraftId(requestId, uid) {
  return `${requestId}_${uid}`;
}

function sortedSignatureFields(fields = []) {
  return [...(fields || [])].sort((a, b) => {
    const pageDiff = Number(a.page || 1) - Number(b.page || 1);
    if (pageDiff) return pageDiff;
    const yDiff = Number(a.y || 0) - Number(b.y || 0);
    if (yDiff) return yDiff;
    return Number(a.x || 0) - Number(b.x || 0);
  });
}

function scrollToSignatureField(fieldId) {
  if (!fieldId) return;
  const el = document.querySelector(`[data-signature-field-id=\"${escapeCssIdent(String(fieldId))}\"]`);
  if (!el) return;
  el.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'center' });
  el.classList.add('located');
  window.setTimeout(() => el.classList.remove('located'), 1300);
}


function escapeCssIdent(value = '') {
  if (window.CSS?.escape) return window.CSS.escape(value);
  return String(value).replace(/[^a-zA-Z0-9_-]/g, '\\$&');
}

function safeFileName(value = 'documento') {
  return String(value || 'documento')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 90) || 'documento';
}

function isPdfDocument(docu = {}) {
  return (docu.contentType || '').includes('pdf') || /\.pdf$/i.test(docu.fileName || '');
}

function signatureStatusRows(docu = {}, currentEmail = '') {
  const current = normalizeEmail(currentEmail);
  const known = new Map();
  (docu.signatureStatus || []).forEach((item) => {
    const email = normalizeEmail(item.email || item.signerEmail || '');
    if (!email) return;
    const signedAt = item.signedAt?.toDate ? item.signedAt.toDate() : item.signedAtIso ? new Date(item.signedAtIso) : item.signedAt ? new Date(item.signedAt) : null;
    known.set(email, {
      email,
      status: item.status === 'signed' ? 'signed' : 'pending',
      displayName: item.displayName || item.signedByName || '',
      signedAtText: signedAt && !Number.isNaN(signedAt.getTime()) ? new Intl.DateTimeFormat('es-AR', { dateStyle: 'short', timeStyle: 'short', timeZone: 'America/Argentina/Buenos_Aires' }).format(signedAt) : 'Fecha no disponible',
      isCurrent: email === current,
    });
  });
  const emails = [...new Set([...(docu.signerEmails || []), ...(docu.allSignerEmails || []), ...(docu.signatureFields || []).map((f) => f.signerEmail)].map(normalizeEmail).filter(Boolean))];
  emails.forEach((email) => {
    if (!known.has(email)) known.set(email, { email, status: 'pending', displayName: '', signedAtText: '', isCurrent: email === current });
  });
  return [...known.values()].sort((a, b) => Number(b.isCurrent) - Number(a.isCurrent) || a.email.localeCompare(b.email));
}

async function ensureServerArtifactForDoc(projectId, docId, docu, type) {
  const field = type === 'signed' ? 'signedPdfPath' : 'certificatePdfPath';
  const existing = docu.status === 'completed' && docu.serverArtifacts?.[field];
  if (existing) return existing;
  const generateArtifacts = httpsCallable(functions, 'generateDocumentArtifacts');
  const result = await generateArtifacts({ projectId, docId });
  const path = result.data?.[field];
  if (!path) throw new Error('La función no devolvió la ruta del archivo generado.');
  return path;
}

async function downloadStoragePath(path, filename) {
  const blob = await getBlob(ref(storage, path));
  downloadBytes(filename, blob, blob.type || 'application/pdf');
}

function usePrivateDocumentPreview(path, expectedHash) {
  const [preview, setPreview] = useState(null);
  useEffect(() => {
    if (!path) return;
    let disposed = false;
    let url;
    getBlob(ref(storage, path)).then(async blob => {
      if (expectedHash && await sha256Bytes(await blob.arrayBuffer()) !== expectedHash) {
        if (!disposed) setPreview({path,expectedHash,error:'El archivo cambió. Pedí una nueva solicitud de firma.'});
        return;
      }
      if (disposed) return;
      url = URL.createObjectURL(blob);
      setPreview({ path, url, expectedHash });
    }).catch(() => {
      if (!disposed) setPreview({ path, expectedHash, error: 'No pudimos abrir el documento con esta cuenta.' });
    });
    return () => { disposed = true; if (url) URL.revokeObjectURL(url); };
  }, [path,expectedHash]);
  return preview?.path === path && preview?.expectedHash === expectedHash ? preview : {};
}

function EditSignatureFields({ project, docu, onClose }) {
  const [fields, setFields] = useState(docu.signatureFields || []);
  const {url,error} = usePrivateDocumentPreview(docu.storagePath,docu.sha256);
  const [busy, setBusy] = useState(false);
  async function save() {
    setBusy(true);
    try {
      const normalizedFields = normalizeSignatureFields(fields);
      const pdf = await PDFDocument.load(await (await fetch(url)).arrayBuffer());
      checkLayout(normalizedFields,docu.signerEmails || [],pdf.getPageCount());
      checkPages(pdf,normalizedFields);
      const batch = writeBatch(db);
      batch.update(doc(db, 'projects', project.id, 'documents', docu.id), { signatureFields: normalizedFields, updatedAt: serverTimestamp() });
      writeSignatureRequests(batch, project, { ...docu, signatureFields: normalizedFields }, true);
      await batch.commit();
      onClose();
    } catch (err) {
      alert(err?.message || 'No pudimos guardar los recuadros de firma.');
    } finally { setBusy(false); }
  }
  return <div className="editorRow"><Card>
    <div className="cardHead"><h3>Campos de firma: {docu.title}</h3><Button variant="ghost" onClick={onClose}>Cerrar</Button></div>
    {url ? <SignatureFieldDesigner fileUrl={url} fileName={docu.fileName} contentType={docu.contentType} signerEmails={docu.signerEmails || []} fields={fields} onChange={setFields}/> : <p>{error||'Cargando vista previa...'}</p>}
    <div className="actions"><Button onClick={save} disabled={busy||!url}>{busy ? 'Guardando...' : 'Guardar campos'}</Button></div>
  </Card></div>;
}

function PendingDoc({ request, user, directOpen = false, onFocus, focusMode = false }) {
  const [legacySigned, setLegacySigned] = useState(false);
  const [open, setOpen] = useState(Boolean(directOpen));
  const isOpen = focusMode || open;
  const signed = request.status === 'signed' || legacySigned;
  const blockRef = useRef(null);
  const [docu, setDocu] = useState(null);
  const [downloadBusy, setDownloadBusy] = useState('');

  useEffect(() => {
    if (directOpen) {
      setOpen(true);
      setTimeout(() => blockRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'start' }), 200);
    }
  }, [directOpen]);

  useEffect(() => {
    if (request.status) return;
    return onSnapshot(doc(db, 'projects', request.projectId, 'documents', request.docId, 'signatures', user.uid),
      snap => setLegacySigned(snap.exists()), err => console.warn('No se pudo cargar estado de firma:', err.message));
  }, [request.projectId, request.docId, request.status, user.uid]);

  useEffect(() => {
    if (!isOpen) return;
    return onSnapshot(doc(db, 'projects', request.projectId, 'documents', request.docId), snap => {
      setDocu(snap.exists() ? { id: snap.id, projectId: request.projectId, ...snap.data() } : null);
    }, () => setDocu(null));
  }, [isOpen, request.projectId, request.docId]);

  async function downloadArtifact(type) {
    if (!docu) return;
    setDownloadBusy(type);
    try {
      const isSigned = type === 'signed';
      if (isSigned && !isPdfDocument(docu)) {
        alert('La descarga de PDF firmado por ahora está disponible para documentos PDF.');
        return;
      }
      const path = await ensureServerArtifactForDoc(request.projectId, request.docId, docu, type);
      const suffix = isSigned ? 'firmado-gb-sign.pdf' : 'certificado-evidencia-gb-sign.pdf';
      await downloadStoragePath(path, `${safeFileName(docu.title || request.title)}-${suffix}`);
    } catch (err) {
      console.error(err);
      alert(`No se pudo descargar el archivo: ${err.message || err}`);
    } finally {
      setDownloadBusy('');
    }
  }

  const statusLabel = signed ? 'Firmado por vos' : 'Pendiente de tu firma';

  return <div className={`pendingBlock ${directOpen ? 'directTarget' : ''} ${focusMode ? 'focusMode' : ''}`} ref={blockRef}>
    {(!focusMode || signed) && <div className="pending">
      <div>
        <strong>{request.title}</strong>
        <small>{request.projectName || 'Proyecto'} · {request.fileName}</small>
      </div>
      <div className="actions">
        <Badge tone={signed ? 'good' : 'warn'}>{signed ? <CheckCircle2 size={14}/> : null}{statusLabel}</Badge>
        {!focusMode && <Button onClick={() => onFocus ? onFocus(request.id) : setOpen((v)=>!v)}>{isOpen ? 'Cerrar' : signed ? 'Ver estado y descargas' : 'Abrir para firmar'}</Button>}
      </div>
    </div>}
    {isOpen && (signed || !focusMode) && <Card className="signerStatusCard">
      <SignatureStatusPanel docu={docu || request} currentEmail={user.email}/>
      {signed && <div className="actions signerDownloads">
        <Button variant="ghost" onClick={() => downloadArtifact('signed')} disabled={!docu || Boolean(downloadBusy)}>
          <Download size={16}/>{downloadBusy === 'signed' ? 'Preparando...' : 'Descargar PDF firmado'}
        </Button>
        <Button variant="ghost" onClick={() => downloadArtifact('certificate')} disabled={!docu || Boolean(downloadBusy)}>
          <Download size={16}/>{downloadBusy === 'certificate' ? 'Preparando...' : 'Descargar certificado'}
        </Button>
      </div>}
    </Card>}
    {isOpen && !signed && focusMode && <details className="signingStatusDisclosure"><summary>Estado de firmas</summary><div className="signingStatusPopover"><SignatureStatusPanel docu={docu || request} currentEmail={user.email}/></div></details>}
    {isOpen && !signed && <SigningRoom key={JSON.stringify([request.id,request.sha256,request.signatureFields])} request={request} user={user} docu={docu}/>}
  </div>;
}

function SignatureStatusPanel({ docu, currentEmail }) {
  const rows = signatureStatusRows(docu || {}, currentEmail);
  if (!rows.length) return <p className="muted">Todavía no hay información de firmantes para este documento.</p>;
  const total = rows.length;
  const signedCount = rows.filter((r) => r.status === 'signed').length;
  return <div className="signatureStatusPanel">
    <div className="statusSummary">
      <strong>Estado de firmas</strong>
      <Badge tone={signedCount === total ? 'good' : 'warn'}>{signedCount}/{total} firmado</Badge>
    </div>
    <div className="signerStatusList">
      {rows.map((r) => <div className={`signerStatusItem ${r.isCurrent ? 'current' : ''}`} key={r.email}>
        <div>
          <strong>{r.email}{r.isCurrent ? ' · vos' : ''}</strong>
          <small>{r.status === 'signed' ? `${r.displayName ? `${r.displayName} · ` : ''}${r.signedAtText}` : 'Pendiente de firma'}</small>
        </div>
        <Badge tone={r.status === 'signed' ? 'good' : 'warn'}>{r.status === 'signed' ? 'Firmado' : 'Pendiente'}</Badge>
      </div>)}
    </div>
  </div>;
}



function MobileCaptureRoute({ request, sessionId, user }) {
  if (!sessionId) {
    return <main className="mobileSignShell"><Card className="mobileSignCard"><ShieldCheck size={38}/><h1>GB Sign</h1><p>Este QR no tiene una sesión de captura válida.</p></Card></main>;
  }
  return <main className="mobileSignShell"><MobileSignatureCaptureOnly request={request} sessionId={sessionId} user={user}/></main>;
}

function MobileQrPrompt({ link, received = false, signatureImage = "" }) {
  const [qrDataUrl, setQrDataUrl] = useState('');
  useEffect(() => {
    let cancelled = false;
    QRCode.toDataURL(link, { margin: 1, width: 220, errorCorrectionLevel: 'M' })
      .then((url) => { if (!cancelled) setQrDataUrl(url); })
      .catch((err) => console.warn('No se pudo generar QR mobile:', err.message));
    return () => { cancelled = true; };
  }, [link]);
  return <div className={`mobileQrPrompt ${received ? 'done' : ''}`}>
    <div><strong><Smartphone size={16}/> Dibujar firma con el celular</strong><span>{received ? 'Firma recibida y cargada en esta computadora. Ahora presioná el recuadro de firma, completá lo faltante y confirmá.' : 'Este QR solo sirve para dibujar la firma con el dedo. La confirmación final sigue en esta computadora.'}</span></div>
    {received ? <div className="mobileQrSignatureThumb">{signatureImage ? <img src={signatureImage} alt="Firma recibida"/> : <CheckCircle2 size={24}/>}<span>Firma cargada</span></div> : qrDataUrl ? <img src={qrDataUrl} alt="QR para dibujar firma desde celular"/> : <span className="muted">Generando QR...</span>}
  </div>;
}

function MobileSignatureCaptureOnly({ request, sessionId, user }) {
  const [signatureImage, setSignatureImage] = useState('');
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);

  async function sendToDesktop() {
    if (!signatureImage) { alert('Dibujá tu firma con el dedo antes de enviarla.'); return; }
    setBusy(true);
    try {
      const finalSignatureImage = await trimSignatureDataUrl(signatureImage);
      setSignatureImage(finalSignatureImage);
      const payload = {
        requestId: request.id,
        projectId: request.projectId,
        docId: request.docId,
        documentSha256: request.sha256,
        signerEmail: normalizeEmail(user.email),
        uid: user.uid,
        displayName: user.displayName || '',
        signatureImage: finalSignatureImage,
        status: 'ready',
        updatedAt: serverTimestamp(),
        updatedAtIso: new Date().toISOString(),
      };
      await setDoc(doc(db, 'mobileSignatureCaptures', sessionId), payload, { merge: true });
      await setDoc(doc(db, 'signatureDrafts', signatureDraftId(request.id, user.uid)), payload, { merge: true });
      setSent(true);
    } catch (err) {
      console.error(err);
      alert(err?.message || 'No se pudo enviar la firma a la computadora.');
    } finally { setBusy(false); }
  }

  if (sent) return <Card className="mobileSignCard success"><CheckCircle2 size={46}/><h1>Firma enviada</h1>{signatureImage && <div className="sentSignaturePreview"><img src={signatureImage} alt="Firma enviada"/></div>}<p>Listo: tu firma ya quedó cargada en la computadora. Volvé a la PC, presioná el recuadro del documento, completá DNI/consentimiento y confirmá.</p><small>{request.title || request.fileName}</small></Card>;

  return <Card className="mobileSignCard captureOnlyCard">
    <div className="mobileSignTop"><Smartphone size={34}/><div><h1>Dibujar firma</h1><p>{request.title || request.fileName || 'Documento'}</p></div></div>
    <p className="muted">Este modo solo captura el dibujo de tu firma y lo envía a la computadora. No confirma la firma todavía.</p>
    <SignaturePad onChange={setSignatureImage}/>
    <Button onClick={sendToDesktop} disabled={busy || !signatureImage}>{busy ? 'Enviando...' : 'Enviar firma a la computadora'}</Button>
  </Card>;
}

function useSigningDocumentViewport(url) {
  const panelRef = useRef(null);
  useEffect(() => {
    const panel = panelRef.current;
    if (!panel) return undefined;
    let frame;
    const update = () => {
      const viewport = panel.querySelector('.pdfPageList') || panel.querySelector('.docPreview');
      if (!viewport) return;
      const fieldStatus = panel.querySelector('.signingFieldStatus');
      const room = panel.closest('.signingRoom, .mobileFullCard');
      const shell = panel.closest('.signFocusShell, .mobileSignShell');
      const bottomSpacing = 16 + (fieldStatus ? fieldStatus.offsetHeight + 8 : 0)
        + (room ? parseFloat(getComputedStyle(room).paddingBottom) || 0 : 0)
        + (shell ? parseFloat(getComputedStyle(shell).paddingBottom) || 0 : 0);
      const available = Math.max(160, Math.floor(window.innerHeight - viewport.getBoundingClientRect().top - bottomSpacing));
      panel.style.setProperty('--signing-document-height', available + 'px');
    };
    const schedule = () => { cancelAnimationFrame(frame); frame = requestAnimationFrame(update); };
    const observer = new ResizeObserver(schedule);
    observer.observe(panel);
    window.addEventListener('resize', schedule);
    schedule();
    return () => { observer.disconnect(); window.removeEventListener('resize', schedule); cancelAnimationFrame(frame); };
  }, [url]);
  return panelRef;
}

function MobileFullSigningRoom({ request, user }) {
  return <PendingDoc request={request} user={user} focusMode/>;
}

function SigningRoom({ request, user, docu }) {
  const { url, error: previewError } = usePrivateDocumentPreview(request.storagePath,request.sha256);
  const documentPanelRef = useSigningDocumentViewport(url);
  const [activeFieldId, setActiveFieldId] = useState('');
  const [reviewedIds, setReviewed] = useState([]);
  const [fieldValues,setValues] = useState({});
  const [reviewConfirmed,setReviewConfirmed] = useState(false);
  const [signatureMode, setSignatureMode] = useState('drawn');
  const [typedName, setTypedName] = useState(user.displayName || '');
  const [signatureImage, setSignatureImage] = useState('');
  const [mobileSignatureReceived, setMobileSignatureReceived] = useState(false);
  const [signatureEditorOpen, setSignatureEditorOpen] = useState(true);
  const [dni, setDni] = useState('');
  const [dniConfirmed, setDniConfirmed] = useState(false);
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const fields = (request.signatureFields || []).filter((f) => normalizeEmail(f.signerEmail) === normalizeEmail(user.email));
  const stamps = sortedSignatureFields(fields.filter(isStamp));
  const next = stamps.find(f=>!reviewedIds.includes(f.id));
  const fieldClicked = stamps.length > 0 && !next;
  const activeField = stamps.find(f=>f.id===activeFieldId);
  const cleanDni = normalizeDni(dni);
  const details = sortedSignatureFields(fields.filter(f=>!isStamp(f)));
  const valueFor = f => f.kind==='dni' ? cleanDni : fieldValues[f.id]?.trim();
  const previewFields = fields.map(f=>({...f,reviewed:reviewedIds.includes(f.id),value:valueFor(f)}));
  const review = {fieldId:activeFieldId, layoutKey:layoutKey(fields), reviewedIds,fieldValues,dniConfirmed,reviewConfirmed};
  useEffect(()=>{setConsent(false);setReviewConfirmed(false)},[signatureMode,typedName,signatureImage,dni,fieldValues,reviewedIds,dniConfirmed]);
  const captureSessionId = useMemo(() => `capture_${request.id}_${user.uid}_${Math.random().toString(36).slice(2)}_${Date.now().toString(36)}`, [request.id, user.uid]);
  const mobileLink = mobileCaptureLink(request.id, captureSessionId);

  useEffect(() => {
    if (!captureSessionId) return;
    const captureRef = doc(db, 'mobileSignatureCaptures', captureSessionId);
    setDoc(captureRef, {
      requestId: request.id,
      projectId: request.projectId,
      docId: request.docId,
      signerEmail: normalizeEmail(user.email),
      uid: user.uid,
      status: 'waiting',
      createdAt: serverTimestamp(),
      createdAtIso: new Date().toISOString(),
      updatedAt: serverTimestamp(),
    }, { merge: true }).catch((err) => console.warn('No se pudo crear sesión mobile:', err.message));
    const draftRef = doc(db, 'signatureDrafts', signatureDraftId(request.id, user.uid));
    const unsubLegacy = onSnapshot(captureRef, (snap) => {
      const data = snap.data() || {};
      if (data.status === 'ready' && data.signatureImage) {
        setSignatureMode('drawn');
        setSignatureImage(data.signatureImage);
        setMobileSignatureReceived(true);
        setSignatureEditorOpen(false);
      }
    }, (err) => console.warn('No se pudo escuchar firma mobile:', err.message));
    const unsubDraft = onSnapshot(draftRef, (snap) => {
      const data = snap.data() || {};
      if (data.status === 'ready' && data.signatureImage) {
        setSignatureMode('drawn');
        setSignatureImage(data.signatureImage);
        setMobileSignatureReceived(true);
        setSignatureEditorOpen(false);
      }
    }, (err) => console.warn('No se pudo escuchar borrador mobile:', err.message));
    return () => { unsubLegacy(); unsubDraft(); };
  }, [captureSessionId, request.id, request.projectId, request.docId, user.uid, user.email]);


  function selectSignatureField(fieldId) {
    const target = fields.find(f=>f.id===fieldId);
    if (!target) return;
    if (!isStamp(target)) {
      document.getElementById('input-'+(target.kind==='dni'?'dni':target.id))?.focus();
      return;
    }
    setActiveFieldId(fieldId);
    if (!reviewedIds.includes(fieldId)) setReviewed(prev=>[...prev,fieldId]);
  }

  async function sign() {
    if (!fieldClicked || !activeField) { alert('Primero tenés que presionar el recuadro de firma marcado dentro del documento.'); return; }
    if (!cleanDni || cleanDni.length < 6) { alert('Completá tu DNI con números.'); return; }
    if (!dniConfirmed) { alert('Tenés que confirmar que el DNI ingresado es correcto.'); return; }
    if (!consent) { alert('Tenés que aceptar el consentimiento de firma electrónica.'); return; }
    if (signatureMode === 'drawn' && !signatureImage) { alert('Dibujá tu firma o elegí la firma cursiva por nombre.'); return; }
    if (signatureMode === 'typed' && !typedName.trim()) { alert('Completá tu nombre para la firma cursiva.'); return; }
    setBusy(true);
    try {
      const finalSignatureImage = signatureMode === 'drawn' ? await trimSignatureDataUrl(signatureImage) : '';
      if (extended(fields)) reviewFields(fields,review,cleanDni);
      const signDocument = httpsCallable(functions, 'signDocument');
      await signDocument({
        projectId: request.projectId,
        docId: request.docId,
        documentSha256: request.sha256,
        requestId: request.id,
        fieldId: activeField.id,
        ...review,
        signatureType: signatureMode,
        signatureImage: signatureMode === 'drawn' ? finalSignatureImage : '',
        typedName: signatureMode === 'typed' ? typedName.trim() : '',
        dni: cleanDni,
        dniEntered: dni.trim(),
        acceptedText: ACCEPTANCE_TEXT,
        clientEvidence: {
          userAgent: navigator.userAgent,
          screen: { width: window.screen?.width || null, height: window.screen?.height || null, pixelRatio: window.devicePixelRatio || 1 },
          timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || '',
          language: navigator.language || '',
        },
      });
    } catch (err) {
      console.error(err);
      alert(err?.message || 'No se pudo completar la firma.');
    } finally { setBusy(false); }
  }


  const hasDrawnSignature = signatureMode === 'drawn' && Boolean(signatureImage);
  const hasTypedSignature = signatureMode === 'typed' && Boolean(typedName.trim());
  const hasSignatureDraft = hasDrawnSignature || hasTypedSignature;
  const missingData = details.find(f=>!valueFor(f));
  const canReview = fieldClicked && !missingData && cleanDni.length >= 6 && dniConfirmed && hasSignatureDraft;
  const hint = !stamps.length ? 'Pedí que asignen tus firmas' : next ? 'Tocá la firma de la página '+next.page :
    !dniConfirmed || cleanDni.length < 6 ? 'Completá y confirmá tu DNI' : missingData ? 'Falta completar '+missingData.label :
    !hasSignatureDraft ? 'Dibujá tu firma o usá tu nombre' : !reviewConfirmed ? 'Revisá la vista previa' : !consent ? 'Aceptá el consentimiento' : '';

  return <Card className="signingRoom">
    <div className="cardHead"><h3>Revisar y firmar</h3><Badge tone={hasSignatureDraft ? 'good' : 'warn'}>{hasSignatureDraft ? 'Firma lista' : 'Firma electrónica'}</Badge></div>
    <div className="signingLayout">
      <section ref={documentPanelRef} className="signingDocument" aria-label="Documento a firmar">
        <div className="signingSectionHeading"><span className="eyebrow">Paso 1</span><h3>Revisá el documento</h3></div>
        <div className={'signStepNotice '+(fieldClicked?'done':'')} aria-live="polite">
          <strong>{reviewedIds.length} de {stamps.length} firmas revisadas</strong>
          {next ? <span>Tocá cada recuadro de firma. Vas a confirmar una sola vez al final.</span> :
            <Button variant="ghost" onClick={()=>document.getElementById('input-dni')?.focus()}>Ir a tus datos</Button>}
        </div>
        {url ? <DocumentPreview url={url} fileName={request.fileName} contentType={request.contentType}
          fields={previewFields} activeFieldId={activeFieldId} onSelectField={selectSignatureField}
          signatures={stamps.filter(f=>reviewedIds.includes(f.id)).flatMap(f=>buildPreviewSignatures(f, signatureMode, signatureImage, typedName))}/>
          : previewError ? <p role="alert">{previewError}</p> : <p>Cargando documento…</p>}
      </section>
      <aside className="signingDetails" aria-label="Datos del firmante y confirmación">
        <div className="signControls">

          <Card>
            <h3>Paso 2 · Tus datos</h3>
            <div className="signerIdentity"><strong>{user.displayName || 'Firmante'}</strong><span>{normalizeEmail(user.email)}</span></div>
            <Field label="DNI" hint={details.some(f=>f.kind==='dni')?'Se repite en todos los campos DNI de este documento.':''}><input id="input-dni" inputMode="numeric" maxLength={12} value={dni} onChange={e=>{setDni(normalizeDni(e.target.value));setDniConfirmed(false)}} placeholder="Ej. 34553626"/></Field>
            {details.filter(f=>f.kind!=='dni').map(f=><Field key={f.id} label={f.label+' · pág. '+f.page}>
              <input id={'input-'+f.id} required maxLength={120} value={fieldValues[f.id]||''} onChange={e=>setValues({...fieldValues,[f.id]:e.target.value})}/>
            </Field>)}
            <label className="check compactCheck"><input type="checkbox" checked={dniConfirmed} onChange={(e)=>setDniConfirmed(e.target.checked)}/><span>Confirmo que el DNI ingresado me corresponde.</span></label>
          </Card>
          <Card className="wideCard">
            <div className="signatureSectionHeader"><h3>Paso 3 · Tu firma</h3>{hasSignatureDraft && signatureEditorOpen && <Button variant="ghost" type="button" onClick={() => setSignatureEditorOpen(false)}>Usar esta firma</Button>}</div>
            {hasSignatureDraft && !signatureEditorOpen ? <div className="signatureReadyCard">
              <div className="signatureReadyPreview">{hasDrawnSignature ? <img src={signatureImage} alt="Firma cargada"/> : <span>{typedName.trim()}</span>}</div>
              <div><strong>Firma lista</strong><p>{mobileSignatureReceived ? 'Recibimos el dibujo desde el celular y ya quedó cargado en esta computadora.' : 'La firma ya quedó cargada para este documento.'}</p><small>Verificá las ubicaciones antes de confirmar.</small></div>
              <div className="actions"><Button variant="ghost" type="button" onClick={() => setSignatureEditorOpen(true)}>Modificar firma</Button></div>
            </div> : <>
              <div className="modeTabs"><button type="button" className={signatureMode === 'drawn' ? 'active' : ''} onClick={() => setSignatureMode('drawn')}>Dibujar</button><button type="button" className={signatureMode === 'typed' ? 'active' : ''} onClick={() => setSignatureMode('typed')}>Nombre cursiva</button></div>
              {signatureMode === 'drawn' ? <SignaturePad onChange={setSignatureImage}/> : <Field label="Nombre a firmar"><input value={typedName} onChange={(e)=>setTypedName(e.target.value)} maxLength={120} placeholder="Tu nombre completo"/></Field>}
            </>}
            <details className="signingQrDisclosure"><summary>{mobileSignatureReceived ? 'Firma del celular recibida' : 'Dibujar con el celular'}</summary><MobileQrPrompt link={mobileLink} received={mobileSignatureReceived} signatureImage={signatureMode === 'drawn' ? signatureImage : ''} /></details>
          </Card>
        </div>
        <Card className="signingConfirmation">
          <h3>Paso 4 · Revisá y confirmá</h3>
          <div className="reviewList">{sortedSignatureFields(fields).map(f=>
            <button type="button" key={f.id} onClick={()=>scrollToSignatureField(f.id)}>
              <span>Pág. {f.page} · {isStamp(f)?'Firma':f.label}</span>
              <strong>{isStamp(f)?reviewedIds.includes(f.id)?'✓ Revisada':'Ir al recuadro':valueFor(f)||'Completar'}</strong>
            </button>)}</div>
          <label className="check"><input type="checkbox" disabled={!canReview} checked={reviewConfirmed} onChange={e=>{setReviewConfirmed(e.target.checked);setConsent(false)}}/><span>Revisé la vista previa y mis datos. Quiero aplicar esta firma en {stamps.length===1?'el recuadro marcado':'los '+stamps.length+' recuadros marcados'}.</span></label>
          <label className="check"><input type="checkbox" disabled={!reviewConfirmed} checked={consent} onChange={e=>setConsent(e.target.checked)}/><span>{ACCEPTANCE_TEXT}</span></label>
          <p role="status">{hint}</p>
          <Button onClick={sign} disabled={busy || !!hint || !url}>{busy ? 'Firmando…' : 'Confirmar firma electrónica'}</Button>
        </Card>
      </aside>
    </div>
  </Card>;
}

function buildPreviewSignatures(activeField, signatureMode, signatureImage, typedName) {
  if (!activeField) return [];
  if (signatureMode === 'drawn' && signatureImage) return [{ field: activeField, image: signatureImage, type: 'drawn' }];
  if (signatureMode === 'typed' && typedName.trim()) return [{ field: activeField, typedName: typedName.trim(), type: 'typed' }];
  return [];
}

function SignatureFieldDesigner({ fileUrl, fileName, contentType, signerEmails, fields, onChange }) {
  const [kind,setKind] = useState('signature');
  const [label,setLabel] = useState('');
  const [message,setMessage] = useState('');
  const [activeEmail, setActiveEmail] = useState(signerEmails[0] || '');
  const [placing, setPlacing] = useState(false);
  const [draft, setDraft] = useState(null);
  const drawingRef = useRef(null);

  useEffect(() => {
    if (!signerEmails.includes(activeEmail)) setActiveEmail(signerEmails[0] || '');
  }, [signerEmails, activeEmail]);

  function point(target, ev) {
    const rect = target.getBoundingClientRect();
    const x = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
    const y = Math.max(0, Math.min(1, (ev.clientY - rect.top) / rect.height));
    return { x, y };
  }

  function start(pageNumber, ev) {
    if (!placing || !activeEmail) return;
    ev.preventDefault();
    ev.stopPropagation();
    ev.currentTarget.setPointerCapture?.(ev.pointerId);
    const p = point(ev.currentTarget, ev);
    const next = { kind, page: pageNumber, sx: p.x, sy: p.y, x: p.x, y: p.y, w: 0, h: 0 };
    drawingRef.current = next;
    setDraft(next);
  }

  function move(pageNumber, ev) {
    if (!drawingRef.current || drawingRef.current.page !== pageNumber) return;
    ev.preventDefault();
    const p = point(ev.currentTarget, ev);
    const base = drawingRef.current;
    const next = normalizeDraftBox({
      ...base,
      x: Math.min(base.sx, p.x),
      y: Math.min(base.sy, p.y),
      w: Math.abs(p.x - base.sx),
      h: Math.abs(p.y - base.sy),
    });
    drawingRef.current = next;
    setDraft(next);
  }

  function end(ev) {
    if (!drawingRef.current) return;
    ev?.preventDefault?.();
    const finalDraft = drawingRef.current;
    drawingRef.current = null;
    setDraft(null);
    setPlacing(false);
    if (!finalDraft || finalDraft.w < 0.025 || finalDraft.h < 0.018) return;
    const boxedDraft = normalizeDraftBox(finalDraft);
    const clean = normalizeEmail(activeEmail);
    const nextField = {
      id: 'field_' + crypto.randomUUID(), kind,
      signerEmail: clean,
      label: kind==='signature' ? (clean===SLOT?'Firma':'Firma de '+clean) : kind==='text'? label.trim() : kind==='dni'?'DNI':'Domicilio',
      page: Number(boxedDraft.page) || 1,
      x: round(boxedDraft.x), y: round(boxedDraft.y), w: round(boxedDraft.w), h: round(boxedDraft.h),
      createdAtClient: new Date().toISOString(),
    };
    try {
      const next = [...fields,nextField];
      checkLayout(next, signerEmails, Infinity, true);
      onChange(next);
      setMessage('');
    } catch(e) { setMessage(e.message) }
  }

  return <div className="signatureDesigner">
    <div className="designerToolbar">
      <Field label="Quién completa"><select value={activeEmail} onChange={e=>setActiveEmail(e.target.value)}>{signerEmails.map(e=><option value={e} key={e}>{e===SLOT?'Cada destinatario':e}</option>)}</select></Field>
      <Field label="Campo"><select value={kind} onChange={e=>setKind(e.target.value)}>
        <option value="signature">Firma</option><option value="dni">DNI confirmado</option>
        <option value="address">Domicilio</option><option value="text">Texto personalizado</option>
      </select></Field>
      {kind==='text' && <Field label="Nombre del dato"><input maxLength={48} value={label} onChange={e=>setLabel(e.target.value)} placeholder="Ej. Localidad"/></Field>}
      <Button type="button" disabled={kind==='text'&&!label.trim()} variant={placing?'primary':'ghost'} onClick={()=>{setPlacing(!placing);setMessage('');setDraft(null);drawingRef.current=null}}>
        <PenLine size={16}/>{placing?'Cancelar':'Colocar campo'}</Button>
    </div>
    <p className="muted">{placing?'Arrastrá sobre la página para marcar la zona.':'Marcá una o varias firmas por persona. Los datos son obligatorios. El DNI se completa una vez y se repite donde lo marques.'}</p>
    {message && <p role="alert">{message}</p>}
    <DocumentSurface
      url={fileUrl}
      fileName={fileName}
      contentType={contentType}
      fields={fields || []}
      activeFieldId={fields.at(-1)?.id}
      designer
      placing={placing}
      draft={draft}
      onPagePointerDown={start}
      onPagePointerMove={move}
      onPagePointerUp={end}
      onPagePointerCancel={()=>{drawingRef.current=null;setDraft(null)}}
    />
    <div className="fieldStatus">
      {signerEmails.map(email => <div className="stack" key={email}>
        <strong>{email===SLOT?'Destinatario':email}</strong>
        {!fields.some(f=>f.signerEmail===email&&isStamp(f)) && <Badge tone="warn">Falta firma</Badge>}
        {sortedSignatureFields(fields.filter(f=>f.signerEmail===email)).map(f=>
          <div className="fieldStatusItem" key={f.id}>
            <Button type="button" variant="ghost" onClick={()=>scrollToSignatureField(f.id)}>Pág. {f.page} · {isStamp(f)?'Firma':f.label}</Button>
            <Button type="button" variant="ghost" onClick={()=>onChange(fields.filter(other=>other.id!==f.id))}>Quitar</Button>
          </div>)}
      </div>)}
    </div>
  </div>;
}

function normalizeDraftBox(box) {
  if (!box) return box;
  const sx = Number.isFinite(box.sx) ? box.sx : box.x;
  const sy = Number.isFinite(box.sy) ? box.sy : box.y;
  const toRight = box.x >= sx;
  const toDown = box.y >= sy;
  const w = Math.max(Number(box.w || 0), isStamp(box) ? MIN_SIGNATURE_FIELD_W : .08);
  const h = Math.max(Number(box.h || 0), isStamp(box) ? MIN_SIGNATURE_FIELD_H : .016);
  let x = toRight ? sx : sx - w;
  let y = toDown ? sy : sy - h;
  x = Math.max(0, Math.min(1 - w, x));
  y = Math.max(0, Math.min(1 - h, y));
  return { ...box, x, y, w, h };
}

function normalizeSignatureFields(fields = []) {
  return (fields || []).map((field) => {
    const normalized = normalizeDraftBox({ ...field, sx: field.x, sy: field.y });
    return { ...field, x: round(normalized.x), y: round(normalized.y), w: round(normalized.w), h: round(normalized.h), minVersion: 'gb-sign-field-v2' };
  });
}

function DocumentPreview({ url, fileName, contentType, fields, activeFieldId, onSelectField, signatures = [] }) {
  return <DocumentSurface url={url} fileName={fileName} contentType={contentType} fields={fields || []} activeFieldId={activeFieldId} onSelectField={onSelectField} signatures={signatures}/>;
}

function DocumentSurface({ url, fileName, contentType, fields = [], activeFieldId, onSelectField, signatures = [], designer = false, placing = false, draft, onPagePointerDown, onPagePointerMove, onPagePointerUp, onPagePointerCancel }) {
  const isImage = (contentType || '').startsWith('image/') || /\.(png|jpe?g|webp|gif)$/i.test(fileName || '');
  const isPdf = (contentType || '').includes('pdf') || /\.pdf$/i.test(fileName || '');
  const className = `docPreview ${designer ? 'designer' : 'readonly'} ${placing ? 'placing' : 'navigating'}`;
  const navigationFields = designer ? [] : sortedSignatureFields(fields.filter(f=>isStamp(f)&&!f.reviewed));
  if (isPdf) return <PdfDocumentSurface className={className} url={url} fileName={fileName} fields={fields} navigationFields={navigationFields} activeFieldId={activeFieldId} onSelectField={onSelectField} signatures={signatures} designer={designer} placing={placing} draft={draft} onPagePointerDown={onPagePointerDown} onPagePointerMove={onPagePointerMove} onPagePointerUp={onPagePointerUp} onPagePointerCancel={onPagePointerCancel}/>;
  if (isImage) return <ImageDocumentSurface className={className} url={url} fileName={fileName} fields={fields} navigationFields={navigationFields} activeFieldId={activeFieldId} onSelectField={onSelectField} signatures={signatures} designer={designer} placing={placing} draft={draft} onPagePointerDown={onPagePointerDown} onPagePointerMove={onPagePointerMove} onPagePointerUp={onPagePointerUp} onPagePointerCancel={onPagePointerCancel}/>;
  return <div className={className}><div className="previewFallback"><strong>{fileName}</strong><p>La vista previa completa depende del navegador. Para marcar campos visuales con precisión conviene subir PDF o imagen.</p></div></div>;
}

function SignatureFieldNavigator({ fields = [], activeFieldId }) {
  const ordered = sortedSignatureFields(fields);
  const [targetIndex, setTargetIndex] = useState(0);
  const [direction, setDirection] = useState('↓');
  const fieldKey = ordered.map((f) => f.id).join('|');
  useEffect(() => { setTargetIndex(0); }, [fieldKey]);
  const activeIndex = ordered.findIndex((f) => f.id === activeFieldId);
  const nextIndex = activeIndex >= 0 ? Math.min(activeIndex + 1, ordered.length - 1) : Math.min(targetIndex, Math.max(0, ordered.length - 1));
  const target = ordered[nextIndex] || ordered[0];
  useEffect(() => {
    if (!target?.id) return undefined;
    function updateDirection() {
      const el = document.querySelector(`[data-signature-field-id=\"${escapeCssIdent(String(target.id))}\"]`);
      const viewport = el?.closest('.pdfPageList') || el?.closest('.docPreview') || null;
      if (!el || !viewport) { setDirection('↓'); return; }
      const rect = el.getBoundingClientRect();
      const bounds = viewport.getBoundingClientRect();
      if (rect.top < bounds.top + 60) setDirection('↑');
      else if (rect.bottom > bounds.bottom - 60) setDirection('↓');
      else setDirection('→');
    }
    updateDirection();
    const targetEl = document.querySelector(`[data-signature-field-id=\"${escapeCssIdent(String(target.id))}\"]`);
    const scroller = targetEl?.closest('.pdfPageList') || targetEl?.closest('.docPreview') || window;
    scroller.addEventListener?.('scroll', updateDirection, { passive: true });
    window.addEventListener('resize', updateDirection);
    return () => {
      scroller.removeEventListener?.('scroll', updateDirection);
      window.removeEventListener('resize', updateDirection);
    };
  }, [target?.id]);
  if (!ordered.length) return null;
  const label = 'Ir a firma pendiente · pág. '+target?.page;
  function jump() {
    scrollToSignatureField(target.id);
    setTargetIndex((nextIndex + 1) % ordered.length);
  }
  return <div className="signatureFieldNavigator">
    <button type="button" onClick={jump}><span className="navArrow">{direction}</span><strong>{label}</strong><small>{ordered.length===1?'Última firma':ordered.length+' pendientes'}</small></button>
  </div>;
}

function ImageDocumentSurface({ className, url, fileName, fields, navigationFields = [], activeFieldId, onSelectField, signatures, designer, placing, draft, onPagePointerDown, onPagePointerMove, onPagePointerUp, onPagePointerCancel }) {
  return <div className={className}>
    <SignatureFieldNavigator fields={navigationFields} activeFieldId={activeFieldId}/>
    <div className="imagePage docPage">
      <img className="previewFile" src={url} alt={fileName || 'Documento'} draggable="false"/>
      <SignaturePageOverlay pageNumber={1} fields={fields} activeFieldId={activeFieldId} onSelectField={onSelectField} signatures={signatures} designer={designer} placing={placing} draft={draft} onPagePointerDown={onPagePointerDown} onPagePointerMove={onPagePointerMove} onPagePointerUp={onPagePointerUp} onPagePointerCancel={onPagePointerCancel}/>
    </div>
  </div>;
}

const PDFJS_CDN_VERSION = '4.10.38';
let pdfJsPromise = null;
async function loadPdfJs() {
  if (!pdfJsPromise) {
    pdfJsPromise = import(/* @vite-ignore */ `https://cdn.jsdelivr.net/npm/pdfjs-dist@${PDFJS_CDN_VERSION}/build/pdf.mjs`).then((pdfjs) => {
      pdfjs.GlobalWorkerOptions.workerSrc = `https://cdn.jsdelivr.net/npm/pdfjs-dist@${PDFJS_CDN_VERSION}/build/pdf.worker.mjs`;
      return pdfjs;
    });
  }
  return pdfJsPromise;
}

function PdfDocumentSurface({ className, url, fileName, fields, navigationFields = [], activeFieldId, onSelectField, signatures, designer, placing, draft, onPagePointerDown, onPagePointerMove, onPagePointerUp, onPagePointerCancel }) {
  const [pdf, setPdf] = useState(null);
  const [pageCount, setPageCount] = useState(0);
  const [zoom,setZoom]=useState(1);
  const list=useRef(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let cancelled = false;
    let task = null;
    setPdf(null); setPageCount(0); setError('');
    loadPdfJs().then((pdfjs) => {
      if (cancelled) return;
      task = pdfjs.getDocument({ url });
      return task.promise;
    }).then((loadedPdf) => {
      if (!loadedPdf || cancelled) return;
      setPdf(loadedPdf);
      setPageCount(loadedPdf.numPages || 0);
    }).catch((err) => {
      if (!cancelled) setError(err?.message || 'No se pudo cargar la vista previa PDF.');
    });
    return () => { cancelled = true; task?.destroy?.(); };
  }, [url]);

  if (error) return <div className={className}><div className="previewFallback"><strong>{fileName}</strong><p>{error}</p><p>Podés abrir el documento original para revisarlo, pero para marcar campos visuales hace falta que cargue la vista previa PDF.</p></div></div>;
  if (!pdf) return <div className={className}><div className="previewFallback"><strong>{fileName}</strong><p>Cargando vista previa del PDF...</p></div></div>;

  return <div className={className}>
    <SignatureFieldNavigator fields={navigationFields} activeFieldId={activeFieldId}/>
    <div className="pdfScrollMeta">
      <span><strong>{pageCount}</strong> {pageCount === 1 ? 'página' : 'páginas'}</span>
      <label>Ir a página <select aria-label="Ir a página" value="" onChange={e=>list.current?.children[Number(e.target.value)-1]?.scrollIntoView({block:'start'})}>
        <option disabled value="">…</option>{Array.from({length:pageCount},(_,i)=><option key={i} value={i+1}>{i+1}</option>)}
      </select></label>
      <div className="pdfZoom"><button type="button" aria-label="Alejar" disabled={zoom<=1} onClick={()=>setZoom(zoom-.25)}>−</button>
        {zoom*100}%<button type="button" aria-label="Acercar" disabled={zoom>=2} onClick={()=>setZoom(zoom+.25)}>+</button></div>
    </div>
    <div ref={list} className="pdfPageList" style={{'--zoom':zoom}} role="region" tabIndex="0" aria-label={`Documento PDF de ${pageCount} ${pageCount === 1 ? 'página' : 'páginas'}`}>
      {Array.from({ length: pageCount }, (_, i) => {
        const pageNumber = i + 1;
        return <PdfPageCanvas key={pageNumber} pdf={pdf} pageNumber={pageNumber}>
          <SignaturePageOverlay pageNumber={pageNumber} fields={fields} activeFieldId={activeFieldId} onSelectField={onSelectField} signatures={signatures} designer={designer} placing={placing} draft={draft} onPagePointerDown={onPagePointerDown} onPagePointerMove={onPagePointerMove} onPagePointerUp={onPagePointerUp} onPagePointerCancel={onPagePointerCancel}/>
        </PdfPageCanvas>;
      })}
    </div>
  </div>;
}

function PdfPageCanvas({ pdf, pageNumber, children }) {
  const pageRef = useRef(null);
  const canvasRef = useRef(null);
  const [pdfPage, setPdfPage] = useState(null);
  const [pageAspect, setPageAspect] = useState(792 / 612);
  const [displayHeight, setDisplayHeight] = useState(0);
  const [isNearViewport, setIsNearViewport] = useState(false);
  const [rendering, setRendering] = useState(true);
  const [renderError, setRenderError] = useState('');

  useEffect(() => {
    let cancelled = false;
    setPdfPage(null);
    setRendering(true);
    setRenderError('');
    pdf.getPage(pageNumber).then((page) => {
      if (cancelled) return;
      const viewport = page.getViewport({ scale: 1 });
      setPageAspect(viewport.height / viewport.width);
      setPdfPage(page);
    }).catch((err) => {
      if (!cancelled) {
        setRendering(false);
        setRenderError(err?.message || 'No se pudo preparar esta página.');
      }
    });
    return () => { cancelled = true; };
  }, [pdf, pageNumber]);

  useEffect(() => {
    const target = pageRef.current;
    const scrollContainer = target?.closest('.pdfPageList');
    if (!target || !scrollContainer) return undefined;
    const updateHeight = () => {
      const targetWidth = target.getBoundingClientRect().width;
      const containerStyle = window.getComputedStyle(scrollContainer);
      const horizontalPadding = parseFloat(containerStyle.paddingLeft || '0') + parseFloat(containerStyle.paddingRight || '0');
      const fallbackWidth = Math.min(920, Math.max(240, scrollContainer.clientWidth - horizontalPadding));
      const pageWidth = targetWidth > 0 ? targetWidth : fallbackWidth;
      const nextHeight = Math.max(1, Math.round(pageWidth * pageAspect));
      setDisplayHeight((current) => Math.abs(current - nextHeight) > 1 ? nextHeight : current);
    };
    updateHeight();
    const resizeObserver = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(updateHeight) : null;
    resizeObserver?.observe(scrollContainer);
    resizeObserver?.observe(target);
    window.addEventListener('resize', updateHeight);
    return () => {
      resizeObserver?.disconnect();
      window.removeEventListener('resize', updateHeight);
    };
  }, [pageAspect, pdf, pageNumber]);

  useEffect(() => {
    const target = pageRef.current;
    if (!target || typeof IntersectionObserver === 'undefined') {
      setIsNearViewport(true);
      return undefined;
    }
    const scrollContainer = target.closest('.pdfPageList');
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        setIsNearViewport(true);
        observer.disconnect();
      }
    }, {
      root: scrollContainer,
      rootMargin: '1200px 0px',
      threshold: 0.01,
    });
    observer.observe(target);
    return () => observer.disconnect();
  }, [pdf, pageNumber]);

  useEffect(() => {
    if (!pdfPage || !isNearViewport) return undefined;
    let cancelled = false;
    let renderTask = null;
    setRendering(true);
    setRenderError('');
    try {
      const canvas = canvasRef.current;
      if (!canvas) return undefined;
      const viewport = pdfPage.getViewport({ scale: 1.5 });
      const outputScale = Math.min(window.devicePixelRatio || 1, 1.5);
      canvas.width = Math.floor(viewport.width * outputScale);
      canvas.height = Math.floor(viewport.height * outputScale);
      const context = canvas.getContext('2d', { alpha: false });
      const transform = outputScale === 1 ? undefined : [outputScale, 0, 0, outputScale, 0, 0];
      renderTask = pdfPage.render({ canvasContext: context, transform, viewport });
      renderTask.promise.then(() => {
        if (!cancelled) setRendering(false);
      }).catch((err) => {
        if (cancelled || err?.name === 'RenderingCancelledException') return;
        setRendering(false);
        setRenderError(err?.message || 'No se pudo mostrar esta página.');
        console.warn('No se pudo renderizar página PDF:', err?.message || err);
      });
    } catch (err) {
      setRendering(false);
      setRenderError(err?.message || 'No se pudo mostrar esta página.');
    }
    return () => {
      cancelled = true;
      renderTask?.cancel?.();
    };
  }, [pdfPage, isNearViewport]);

  return <div
    ref={pageRef}
    className="pdfPage docPage"
    style={{
      aspectRatio: `1 / ${pageAspect}`,
      height: displayHeight ? `${displayHeight}px` : undefined,
      minHeight: displayHeight ? `${displayHeight}px` : undefined,
    }}
  >
    <div className="pageLabel">Página {pageNumber}</div>
    <canvas ref={canvasRef} className={`pdfCanvas ${rendering ? 'loading' : ''}`}/>
    {rendering && <div className="pageLoading" aria-hidden="true"><span/></div>}
    {renderError && <div className="pageRenderError"><strong>No pudimos mostrar esta página.</strong><small>{renderError}</small></div>}
    <div inert={rendering || !!renderError}>{children}</div>
  </div>;
}

function SignaturePageOverlay({ pageNumber, fields, activeFieldId, onSelectField, draft, signatures = [], designer = false, placing = false, onPagePointerDown, onPagePointerMove, onPagePointerUp, onPagePointerCancel }) {
  const pageFields = (fields || []).filter((f) => Number(f.page || 1) === Number(pageNumber));
  const pageDraft = draft && Number(draft.page || 1) === Number(pageNumber) ? draft : null;
  const pageSignatures = (signatures || []).filter((sig) => Number(sig.field?.page || 1) === Number(pageNumber));
  return <div
    className={`signatureOverlay ${designer ? 'designerOverlay' : ''} ${placing ? 'placingOverlay' : 'navigateOverlay'}`}
    onPointerDown={(ev) => onPagePointerDown?.(pageNumber, ev)}
    onPointerMove={(ev) => onPagePointerMove?.(pageNumber, ev)}
    onPointerUp={onPagePointerUp}
    onPointerCancel={onPagePointerCancel}
    onPointerLeave={onPagePointerUp}
  >
    {pageFields.map((f) => designer
      ? <div key={f.id} data-signature-field-id={f.id} className={`signatureRect ${f.id === activeFieldId ? 'active' : ''}`} style={rectStyle(f)}><span className="fieldLabel">{f.label || f.signerEmail}</span></div>
      : <button type="button" key={f.id} data-signature-field-id={f.id} className={`signatureRect ${f.reviewed ? 'active' : ''} ${isStamp(f)?'':'dataRect'}`} style={rectStyle(f)} onClick={(e) => { e.preventDefault(); onSelectField?.(f.id); }}>
        {isStamp(f) ? <span className="signatureHintChip">{f.reviewed?'✓ Revisada':'Tocá para revisar'}</span>
          : <span className="dataValue" title={f.value||f.label}>{f.value||f.label}</span>}
      </button>
    )}
    {pageSignatures.map((sig) => <div key={sig.field.id} className="signatureVisual" style={signatureVisualRectStyle(sig.field)}>{sig.type === 'drawn' ? <img src={sig.image} alt="Firma"/> : <span>{sig.typedName}</span>}</div>)}
    {pageDraft && <div className="signatureRect draft" style={rectStyle(pageDraft)}><span>Nuevo campo · mínimo recomendado</span></div>}
  </div>;
}

function rectStyle(f) {
  return { left: `${f.x * 100}%`, top: `${f.y * 100}%`, width: `${f.w * 100}%`, height: `${f.h * 100}%` };
}

function signatureVisualRectStyle(f) {
  const w = Math.min(Number(f.w || 0), MAX_SIGNATURE_FIELD_VISUAL_W);
  const h = Math.min(Number(f.h || 0), MAX_SIGNATURE_FIELD_VISUAL_H);
  const x = Number(f.x || 0) + Math.max(0, (Number(f.w || 0) - w) / 2);
  const y = Number(f.y || 0) + Math.max(0, (Number(f.h || 0) - h) / 2);
  return { left: `${x * 100}%`, top: `${y * 100}%`, width: `${w * 100}%`, height: `${h * 100}%` };
}

function round(value) {
  return Math.round(value * 10000) / 10000;
}

function normalizeDni(value) {
  return String(value || '').replace(/\D/g, '').slice(0, 12);
}

function SignaturePad({ onChange }) {
  const canvasRef = useRef(null);
  const drawingRef = useRef(false);
  const hasInkRef = useRef(false);
  const [empty, setEmpty] = useState(true);

  useEffect(() => {
    const canvas = canvasRef.current;
    const dpr = window.devicePixelRatio || 1;
    const rect = canvas.getBoundingClientRect();
    canvas.width = Math.max(1, Math.floor(rect.width * dpr));
    canvas.height = Math.max(1, Math.floor(rect.height * dpr));
    const ctx = canvas.getContext('2d');
    ctx.scale(dpr, dpr);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.lineWidth = 2.4;
    ctx.strokeStyle = '#141414';
  }, []);

  function pos(ev) {
    const rect = canvasRef.current.getBoundingClientRect();
    return { x: ev.clientX - rect.left, y: ev.clientY - rect.top };
  }

  function currentDataUrl({ cropped = false } = {}) {
    const canvas = canvasRef.current;
    if (!canvas) return '';
    return cropped ? cropCanvasToInk(canvas) : canvas.toDataURL('image/png');
  }

  function begin(ev) {
    ev.preventDefault();
    ev.stopPropagation();
    ev.currentTarget.setPointerCapture?.(ev.pointerId);
    drawingRef.current = true;
    const ctx = canvasRef.current.getContext('2d');
    const p = pos(ev);
    ctx.beginPath();
    ctx.moveTo(p.x, p.y);
    ctx.lineTo(p.x + 0.01, p.y + 0.01);
    ctx.stroke();
    hasInkRef.current = true;
    setEmpty(false);
    onChange(currentDataUrl());
  }

  function move(ev) {
    if (!drawingRef.current) return;
    ev.preventDefault();
    ev.stopPropagation();
    const ctx = canvasRef.current.getContext('2d');
    const p = pos(ev);
    ctx.lineTo(p.x, p.y);
    ctx.stroke();
    hasInkRef.current = true;
    setEmpty(false);
    onChange(currentDataUrl());
  }

  function end(ev) {
    if (!drawingRef.current) return;
    ev?.preventDefault?.();
    ev?.stopPropagation?.();
    ev?.currentTarget?.releasePointerCapture?.(ev.pointerId);
    drawingRef.current = false;
    if (hasInkRef.current) onChange(currentDataUrl({ cropped: true }));
  }

  function clear() {
    const canvas = canvasRef.current;
    const ctx = canvas.getContext('2d');
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.restore();
    hasInkRef.current = false;
    setEmpty(true);
    onChange('');
  }

  return <div className="padWrap" onContextMenu={(e) => e.preventDefault()}>
    <canvas
      ref={canvasRef}
      className="signaturePad"
      draggable="false"
      onPointerDown={begin}
      onPointerMove={move}
      onPointerUp={end}
      onPointerCancel={end}
      onPointerLeave={end}
    />
    <Button variant="ghost" type="button" onClick={clear}>Limpiar firma</Button>
  </div>;
}

function cropCanvasToInk(canvas) {
  const ctx = canvas.getContext('2d');
  const { width, height } = canvas;
  const image = ctx.getImageData(0, 0, width, height);
  const data = image.data;
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 4;
      const alpha = data[i + 3];
      if (alpha > 8) {
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < minX || maxY < minY) return canvas.toDataURL('image/png');
  const pad = Math.max(2, Math.round(Math.max(maxX - minX, maxY - minY) * 0.025));
  minX = Math.max(0, minX - pad);
  minY = Math.max(0, minY - pad);
  maxX = Math.min(width - 1, maxX + pad);
  maxY = Math.min(height - 1, maxY + pad);
  const cropW = Math.max(1, maxX - minX + 1);
  const cropH = Math.max(1, maxY - minY + 1);
  const out = document.createElement('canvas');
  out.width = cropW;
  out.height = cropH;
  out.getContext('2d').drawImage(canvas, minX, minY, cropW, cropH, 0, 0, cropW, cropH);
  return out.toDataURL('image/png');
}


function trimSignatureDataUrl(dataUrl = '') {
  if (!String(dataUrl).startsWith('data:image/png;base64,')) return Promise.resolve(dataUrl);
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, img.naturalWidth || img.width);
        canvas.height = Math.max(1, img.naturalHeight || img.height);
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0);
        resolve(cropCanvasToInk(canvas));
      } catch {
        resolve(dataUrl);
      }
    };
    img.onerror = () => resolve(dataUrl);
    img.src = dataUrl;
  });
}

function useObjectUrl(file) {
  const [url, setUrl] = useState('');
  useEffect(() => {
    if (!file) { setUrl(''); return; }
    const next = URL.createObjectURL(file);
    setUrl(next);
    return () => URL.revokeObjectURL(next);
  }, [file]);
  return url;
}
