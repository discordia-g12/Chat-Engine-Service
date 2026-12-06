/**
 * Tipo real de un adjunto según sus primeros bytes (la "firma" o magic number), sin confiar en la extensión
 * ni en el Content-Type que manda el cliente: un .exe renombrado a foto.png declara image/png, pero sus bytes
 * empiezan con "MZ". Solo reconoce los formatos que acepta Chat (StorageService.ALLOWED_EXTENSIONS).
 */

export type DetectedFileType =
  | 'image/jpeg'
  | 'image/png'
  | 'image/gif'
  | 'image/webp'
  | 'application/pdf'
  | 'application/zip'
  | 'text/plain';

/** Extensiones que corresponden a cada tipo: la del nombre tiene que coincidir con el contenido. */
export const EXTENSIONS_BY_TYPE: Record<DetectedFileType, readonly string[]> = {
  'image/jpeg': ['.jpg', '.jpeg'],
  'image/png': ['.png'],
  'image/gif': ['.gif'],
  'image/webp': ['.webp'],
  'application/pdf': ['.pdf'],
  'application/zip': ['.zip'],
  'text/plain': ['.txt'],
};

const IMAGE_EXTENSIONS = ['.jpg', '.jpeg', '.png', '.gif', '.webp'];

/**
 * Si la extensión del nombre sirve para ese contenido. Entre imágenes no se exige que coincida: es común un
 * PNG guardado como .jpg (descargas, apps de mensajería) y el tipo que se guarda es el detectado, no el de la
 * extensión. Para el resto, sí: un ZIP llamado .pdf o un binario llamado .txt no pasan.
 */
export function extensionMatches(detected: DetectedFileType, ext: string): boolean {
  if (detected.startsWith('image/')) return IMAGE_EXTENSIONS.includes(ext);
  return EXTENSIONS_BY_TYPE[detected].includes(ext);
}

/** Bytes que se miran para decidir si es texto: alcanza para descartar un binario sin recorrer todo el archivo. */
const TEXT_SAMPLE_BYTES = 8 * 1024;

function startsWith(data: Uint8Array, signature: readonly number[], offset = 0): boolean {
  if (data.length < offset + signature.length) return false;
  return signature.every((byte, i) => data[offset + i] === byte);
}

const ascii = (text: string): number[] => Array.from(text, (ch) => ch.charCodeAt(0));

/**
 * Texto plano: ningún byte de control salvo tabulación, saltos de línea, form feed y escape. Un binario
 * (ejecutable, imagen, comprimido) casi siempre tiene un byte 0 o de control en los primeros KB.
 */
function looksLikeText(data: Uint8Array): boolean {
  const sample = data.subarray(0, TEXT_SAMPLE_BYTES);
  for (const byte of sample) {
    const allowedControl = byte === 0x09 || byte === 0x0a || byte === 0x0c || byte === 0x0d || byte === 0x1b;
    if ((byte < 0x20 && !allowedControl) || byte === 0x7f) return false;
  }
  return true;
}

/** El tipo real del archivo, o null si no es ninguno de los permitidos (o está vacío). */
export function detectFileType(data: Uint8Array): DetectedFileType | null {
  if (data.length === 0) return null;
  if (startsWith(data, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (startsWith(data, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (startsWith(data, ascii('GIF87a')) || startsWith(data, ascii('GIF89a'))) return 'image/gif';
  if (startsWith(data, ascii('RIFF')) && startsWith(data, ascii('WEBP'), 8)) return 'image/webp';
  if (startsWith(data, ascii('%PDF-'))) return 'application/pdf';
  // Un ZIP empieza con un archivo local (PK 03 04) o, si está vacío, con el fin del directorio (PK 05 06)
  if (startsWith(data, [0x50, 0x4b, 0x03, 0x04]) || startsWith(data, [0x50, 0x4b, 0x05, 0x06])) {
    return 'application/zip';
  }
  if (looksLikeText(data)) return 'text/plain';
  return null;
}
