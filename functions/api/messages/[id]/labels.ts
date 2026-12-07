import { messageLabelsSchema } from '../../../../shared/schemas'
import type { Env } from '../../../_lib/env'
import { fail, json, readJson } from '../../../_lib/http'
import { labelTargetsForThread, labelsForMessageThread } from '../../../_lib/labels'
import { isSchemaError, schemaOutdated } from '../../../_lib/schema'

export const onRequestGet: PagesFunction<Env> = async (context) => {
  try {
    const id = context.params.id as string
    return json({ labelIds: await labelsForMessageThread(context.env, id) })
  } catch (error) {
    if (isSchemaError(error)) {
      return schemaOutdated(error)
    }
    throw error
  }
}

export const onRequestPut: PagesFunction<Env> = async (context) => {
  try {
    return await putLabels(context)
  } catch (error) {
    if (isSchemaError(error)) {
      return schemaOutdated(error)
    }
    throw error
  }
}

async function putLabels(context: Parameters<PagesFunction<Env>>[0]): Promise<Response> {
  const id = context.params.id as string
  const targets = await labelTargetsForThread(context.env, id)
  if (targets.length === 0) {
    return fail('Message not found', 404, undefined, 'message_not_found')
  }
  const body = await readJson<unknown>(context.request)
  const parsed = messageLabelsSchema.safeParse(body)
  if (!parsed.success) {
    return fail(
      'Invalid labels',
      400,
      parsed.error.issues.map((issue) => issue.message).join('; '),
      'label_invalid',
    )
  }
  const labelIds = [...new Set(parsed.data.labelIds)]

  if (labelIds.length > 0) {
    const placeholders = labelIds.map(() => '?').join(', ')
    const found = await context.env.DB.prepare(
      `SELECT id FROM labels WHERE id IN (${placeholders})`,
    )
      .bind(...labelIds)
      .all<{ id: string }>()
    if (found.results.length !== labelIds.length) {
      return fail('Label not found', 404, undefined, 'label_not_found')
    }
  }

  const existing = await labelsForMessageThread(context.env, id)
  const toAdd = labelIds.filter((labelId) => !existing.includes(labelId))
  const toRemove = existing.filter((labelId) => !labelIds.includes(labelId))
  const createdAt = new Date().toISOString()
  const statements: D1PreparedStatement[] = []
  for (const target of targets) {
    for (const labelId of toRemove) {
      statements.push(
        context.env.DB.prepare(
          'DELETE FROM message_labels WHERE message_id = ? AND label_id = ?',
        ).bind(target.id, labelId),
      )
    }
    for (const labelId of toAdd) {
      statements.push(
        context.env.DB.prepare(
          'INSERT OR IGNORE INTO message_labels (message_id, account_id, folder, label_id, created_at) VALUES (?, ?, ?, ?, ?)',
        ).bind(target.id, target.account_id, target.folder, labelId, createdAt),
      )
    }
  }
  for (let index = 0; index < statements.length; index += 100) {
    await context.env.DB.batch(statements.slice(index, index + 100))
  }
  return json({ ok: true, labelIds })
}
