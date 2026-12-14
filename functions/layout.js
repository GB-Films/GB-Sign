// Shared by the PDF editor and signDocument. Never trust fields sent by a signer.
export const SLOT = 'destinatario'
export const isStamp = f => !f.kind || f.kind === 'signature'
export const extended = fields => fields.length > 1 || fields.some(f => !isStamp(f))
export const validEmail = e => typeof e === 'string' && e.length <= 254 && /^[^\s@/]+@[^\s@/]+\.[^\s@/]+$/.test(e)
export const printable = text => typeof text === 'string' && /^[\x20-\x7e\xa0-\xff€–—’“”]*$/.test(text)

export function layoutKey(fields) {
  return JSON.stringify(fields.map(f => [f.id, f.signerEmail, f.kind || 'signature', f.label || '', f.page, f.x, f.y, f.w, f.h]))
}

export function checkLayout(fields, emails, pages = Infinity, draft = false) {
  if (!Array.isArray(fields) || !fields.length || fields.length > 100) throw Error('Marcá de 1 a 100 campos.')
  const ids = new Set()
  for (const [index, f] of fields.entries()) {
    if (!f || typeof f.id !== 'string' || !/^[\w-]{1,300}$/.test(f.id) || ids.has(f.id) || !emails.includes(f.signerEmail))
      throw Error('Revisá el identificador y el destinatario de cada campo.')
    ids.add(f.id)
    if (!isStamp(f) && !['dni', 'text', 'address'].includes(f.kind)) throw Error('Tipo de campo inválido.')
    if (!isStamp(f) && (!printable(f.label) || !f.label.trim() || f.label.length > 48)) throw Error('Indicá el nombre del campo.')
    if (!Number.isInteger(f.page) || f.page < 1 || f.page > pages ||
      ![f.x,f.y,f.w,f.h].every(Number.isFinite) || f.x < 0 || f.y < 0 ||
      f.w < (isStamp(f) ? .14 : .08) || f.h < (isStamp(f) ? .045 : .016) ||
      f.x + f.w > 1.000001 || f.y + f.h > 1.000001) throw Error('Ubicá cada campo dentro de una página del PDF.')
    if (fields.slice(0,index).some(g => g.page === f.page && f.x < g.x+g.w-1e-6 && g.x < f.x+f.w-1e-6 &&
        f.y < g.y+g.h-1e-6 && g.y < f.y+f.h-1e-6)) throw Error('Hay campos superpuestos en la página ' + f.page + '. Mové uno de ellos.')
  }
  if (!draft && emails.some(e => !fields.some(f => f.signerEmail === e && isStamp(f)))) throw Error('Falta al menos una firma por persona.')
}

export function reviewFields(fields, data, dni) {
  if (data.layoutKey !== layoutKey(fields)) throw Error('Los campos cambiaron. Volvé a revisar el documento.')
  const stamps = fields.filter(isStamp)
  const ids = data.reviewedIds
  if (!Array.isArray(ids) || ids.length !== stamps.length || stamps.some(f => !ids.includes(f.id)) || !ids.includes(data.fieldId))
    throw Error('Revisá y tocá cada uno de tus recuadros de firma.')
  const values = data.fieldValues
  if (!values || typeof values !== 'object' || Array.isArray(values) ||
      Object.keys(values).some(id => !fields.some(f => !isStamp(f) && f.kind !== 'dni' && f.id === id)))
    throw Error('Hay datos que no corresponden a tus campos.')
  const completedFields = fields.filter(f => !isStamp(f)).map(f => {
    const value = f.kind === 'dni' ? dni : values[f.id]
    if (!printable(value) || value.length > 120 || !value.trim() || (f.kind === 'address' && value.trim().length < 4))
      throw Error('Completá ' + f.label + ' con texto válido (hasta 120 caracteres).')
    return { ...f, value: value.trim() }
  })
  if (!/^\d{6,12}$/.test(dni) || data.dniConfirmed !== true || data.reviewConfirmed !== true)
    throw Error('Confirmá tu DNI, los datos y las ubicaciones de firma.')
  return { signatureFields: stamps, completedFields, reviewedIds: ids, reviewConfirmed: true }
}
export function checkPages(pdf, fields) {
  for (const f of fields) {
    const page = pdf.getPage(f.page - 1)
    const box = page.getCropBox()
    const { width, height } = page.getSize()
    if (page.getRotation().angle || box.x || box.y || box.width !== width || box.height !== height ||
        width*f.w < (isStamp(f) ? 65 : 28) || height*f.h < (isStamp(f) ? 30 : 10))
      throw Error('En la página ' + f.page + ' usá un PDF sin giro ni recorte y campos de tamaño legible.')
  }
}
