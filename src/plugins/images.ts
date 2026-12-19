import type { AudioAttachment, ImageAttachment } from '../contracts.ts'

const png = Buffer.from('89504e470d0a1a0a', 'hex')
const jpeg = Buffer.from('ffd8ff', 'hex')

export function validateAudio({ mimeType, data }: AudioAttachment) {
  if (!data || data.length > 1024 * 1024) throw Error('Expected a short base64 audio clip')
  const bytes = Buffer.from(data, 'base64')
  const type = bytes.toString('ascii', 0, 4)
  const wav = type === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WAVE'
  const mp3 = type.startsWith('ID3') || (bytes[0] === 255 && (bytes[1]! & 0xe0) === 0xe0)
  if (
    bytes.toString('base64') !== data ||
    !(mimeType === 'audio/wav' ? wav : ['audio/mpeg', 'audio/mp3'].includes(mimeType) && mp3)
  )
    throw Error('Expected a matching WAV or MP3 clip')
}

export function imageType(bytes: Buffer): ImageAttachment['mimeType'] | undefined {
  if (bytes.subarray(0, 8).equals(png)) return 'image/png'
  if (bytes.subarray(0, 3).equals(jpeg)) return 'image/jpeg'
  if (bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP')
    return 'image/webp'
  return undefined
}

/** Validate the envelope and magic bytes only. No image decoding or decompression. */
export function validateImages(images: readonly ImageAttachment[]): void {
  if (!Array.isArray(images) || images.length > 3) throw new RangeError('At most 3 images per task')
  let remaining = 4 * 1024 * 1024
  for (const image of images) {
    if (typeof image?.data !== 'string' || !image.data) throw Error('Expected a base64 image')
    if (image.data.length > Math.ceil(remaining / 3) * 4)
      throw new RangeError('Images exceed 4 MiB')
    const bytes = Buffer.from(image.data, 'base64')
    remaining -= bytes.length
    if (remaining < 0) throw new RangeError('Images exceed 4 MiB')
    if (bytes.toString('base64') !== image.data) throw Error('Invalid base64 image')
    const type = imageType(bytes)
    if (!type || type !== image.mimeType) throw Error('Expected a matching PNG, JPEG or WebP image')
  }
}
