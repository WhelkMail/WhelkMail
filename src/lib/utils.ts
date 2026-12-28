import { clsx, type ClassValue } from 'clsx'
import { twMerge } from 'tailwind-merge'
import type { LabelColor } from '../../shared/types'

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs))
}

export function formatDate(value: string, locale: string = 'en'): string {
  const date = new Date(value)
  const now = new Date()
  const intl =
    locale === 'pt-BR' ? 'pt-BR' : locale === 'it' ? 'it-IT' : locale === 'zh-CN' ? 'zh-CN' : 'en-US'
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  if (sameDay) {
    return new Intl.DateTimeFormat(intl, { hour: '2-digit', minute: '2-digit' }).format(date)
  }
  if (date.getFullYear() === now.getFullYear()) {
    return new Intl.DateTimeFormat(intl, { day: 'numeric', month: 'short' }).format(date)
  }
  return new Intl.DateTimeFormat(intl, { day: '2-digit', month: '2-digit', year: '2-digit' }).format(date)
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export function initials(value: string): string {
  const cleaned = value.trim()
  if (!cleaned) {
    return '?'
  }
  const parts = cleaned.split(/\s+/)
  if (parts.length > 1) {
    return `${parts[0][0]}${parts[1][0]}`.toUpperCase()
  }
  return cleaned.slice(0, 2).toUpperCase()
}

/**
 * Split a recipient field into a list of bare email addresses.
 *
 * Picking a contact inserts `Name <addr>` (see `displayAddress`), so the field
 * can mix plain addresses with `Name <addr>` entries, quotes and separators.
 * Commas and semicolons inside a quoted name or inside angle brackets do not
 * split, and the display name is dropped: the API only accepts addresses.
 */
export function parseAddresses(value: string): string[] {
  return splitAddressList(value)
    .map((part) => bareAddress(part))
    .filter(Boolean)
}

function splitAddressList(value: string): string[] {
  const parts: string[] = []
  let current = ''
  let inQuotes = false
  let inBrackets = false
  for (const char of value) {
    if (char === '"') {
      inQuotes = !inQuotes
      current += char
      continue
    }
    if (!inQuotes) {
      if (char === '<') {
        inBrackets = true
      } else if (char === '>') {
        inBrackets = false
      } else if (!inBrackets && (char === ',' || char === ';')) {
        parts.push(current)
        current = ''
        continue
      }
    }
    current += char
  }
  parts.push(current)
  return parts
}

function bareAddress(part: string): string {
  const bracketed = part.match(/<([^<>]*)>/)
  const address = (bracketed ? bracketed[1] : part).trim()
  if (!address) {
    return ''
  }
  return address.replace(/^["']+|["']+$/g, '').trim().toLowerCase()
}

export function isValidEmail(value: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)
}

/**
 * Prefix matching for recipient suggestions: every typed token must start a
 * word of the name/company, or the email must start with it. Typing "m" no
 * longer matches indirizzo@gmail.com; "rossi" matches "Mario Rossi".
 */
export function matchesContactPrefix(
  contact: { name: string; email: string; company?: string },
  query: string,
): boolean {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (tokens.length === 0) {
    return false
  }
  const words = `${contact.name} ${contact.company ?? ''}`
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
  const email = contact.email.toLowerCase()
  return tokens.every(
    (token) => email.startsWith(token) || words.some((word) => word.startsWith(token)),
  )
}

/** Readable display name for an address that is not in the address book yet. */
export function nameFromEmail(email: string): string {
  const local = email.split('@')[0] ?? email
  return (
    local
      .replace(/[._+-]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/\b\w/g, (letter) => letter.toUpperCase()) || email
  )
}

export async function fileToBase64(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer())
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}

export function displayAddress(address: { name: string | null; email: string }): string {
  return address.name ? `${address.name} <${address.email}>` : address.email
}

export const LABEL_COLORS: { id: LabelColor; className: string; dot: string }[] = [
  { id: 'blue', className: 'bg-blue-50 text-blue-700', dot: 'bg-blue-500' },
  { id: 'emerald', className: 'bg-emerald-50 text-emerald-700', dot: 'bg-emerald-500' },
  { id: 'amber', className: 'bg-amber-50 text-amber-800', dot: 'bg-amber-500' },
  { id: 'violet', className: 'bg-violet-50 text-violet-700', dot: 'bg-violet-500' },
  { id: 'rose', className: 'bg-rose-50 text-rose-700', dot: 'bg-rose-500' },
  { id: 'cyan', className: 'bg-cyan-50 text-cyan-700', dot: 'bg-cyan-500' },
  { id: 'lime', className: 'bg-lime-50 text-lime-700', dot: 'bg-lime-500' },
]

export function labelStyle(color: LabelColor): string {
  return LABEL_COLORS.find((item) => item.id === color)?.className ?? LABEL_COLORS[0].className
}

export function labelDot(color: LabelColor): string {
  return LABEL_COLORS.find((item) => item.id === color)?.dot ?? LABEL_COLORS[0].dot
}

