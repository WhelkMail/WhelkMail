import { getAccountRow, listAccountRows } from '../../_lib/db'
import type { Env } from '../../_lib/env'
import { fail, json } from '../../_lib/http'
import { clampPageSize, decodePageCursor, encodePageCursor } from '../../../shared/paging'
import { isSchemaError, schemaOutdated } from '../../_lib/schema'

interface ArchivedRow {
  id: string
  account_id: string
  original_message_id: string
  subject: string | null
  from_email: string | null
  sent_at: string | null
  archived_at: string
  status: string
  storage_driver: string
  sort_date: string
}

export const onRequestGet: PagesFunction<Env> = async (context) => {
  const url = new URL(context.request.url)
  const accountId = url.searchParams.get('accountId') ?? 'all'
  const before = decodePageCursor(url.searchParams.get('before'))
  const limit = clampPageSize(Number(url.searchParams.get('limit') ?? ''))
  const accounts =
    accountId === 'all' ? await listAccountRows(context.env) : [await getAccountRow(context.env, accountId)]
  if (accountId !== 'all' && !accounts[0]) {
    return fail('Account not found', 404, undefined, 'account_not_found')
  }
  const validAccounts = accounts.filter((account): account is NonNullable<typeof account> => Boolean(account))
  const byId = new Map(validAccounts.map((account) => [account.id, account]))
  if (validAccounts.length === 0) {
    return json({ entries: [], nextCursor: null })
  }
  const idsJson = JSON.stringify(validAccounts.map((account) => account.id))
  const cursorClause = before
    ? ' AND (sort_date < ? OR (sort_date = ? AND id < ?))'
    : ''
  const params: (string | number)[] = [idsJson]
  if (before) {
    params.push(before.date, before.date, before.id)
  }
  params.push(limit + 1)
  let rows
  try {
    rows = await context.env.DB.prepare(
      `SELECT am.id, am.account_id, am.original_message_id, am.subject, am.from_email, am.sent_at,
              am.archived_at, am.status, am.storage_driver,
              COALESCE(am.sent_at, am.archived_at) AS sort_date
         FROM archived_messages am
        WHERE am.account_id IN (SELECT value FROM json_each(?))${cursorClause}
        ORDER BY sort_date DESC, am.id DESC LIMIT ?`,
    )
      .bind(...params)
      .all<ArchivedRow>()
  } catch (error) {
    // A missing table/column means the schema is not migrated: say so instead
    // of presenting an empty archive, which would look like data loss. Other
    // database errors propagate as a real server error.
    if (isSchemaError(error)) {
      return schemaOutdated(error)
    }
    throw error
  }
  const pageRows = rows.results.slice(0, limit)
  const last = pageRows[pageRows.length - 1]
  const nextCursor =
    rows.results.length > limit && last
      ? encodePageCursor({ date: last.sort_date, id: last.id })
      : null
  const entries = pageRows
    .map((row) => {
      const account = byId.get(row.account_id)
      if (!account) {
        return null
      }
      return {
        id: row.id,
        accountId: row.account_id,
        accountEmail: account.email,
        originalMessageId: row.original_message_id,
        subject: row.subject ?? '',
        fromEmail: row.from_email ?? '',
        sentAt: row.sent_at,
        archivedAt: row.archived_at,
        status: row.status,
        driver: row.storage_driver,
      }
    })
    .filter((entry): entry is NonNullable<typeof entry> => Boolean(entry))
  return json({ entries, nextCursor })
}
