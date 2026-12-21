import { getSql } from '@/db';
import { projectFromResource } from '@/lib/project-transfer';
import { recordSchema } from '@/lib/validation';
import { requireApiAccess } from '@/lib/auth';
export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  const denied = await requireApiAccess(req); if (denied) return denied;
  try {
    const sql = getSql();
    const [meta] = await sql`SELECT count(*)::text || ':' || coalesce(max(updated_at)::text, '') || ':' || coalesce(sum(revision)::text, '0') AS ver FROM records`;
    const etag = `W/"${meta?.ver ?? '0::0'}"`;
    if (req.headers.get('if-none-match') === etag) {
      return new Response(null, { status: 304, headers: { ETag: etag, 'Cache-Control': 'private, no-cache' } });
    }
    const rows = await sql`SELECT data,revision FROM records ORDER BY updated_at DESC`;
    return Response.json(
      {records: rows.map(x => ({...x.data, revision:x.revision}))},
      {headers: { ETag: etag, 'Cache-Control': 'private, no-cache' }},
    );
  } catch (err) {
    console.error('[api/records GET]', err);
    return Response.json({error:'暂时无法读取资源，请稍后重试。输入不会被清空。'},{status:503});
  }
}

export async function POST(req: Request) {
  const denied = await requireApiAccess(req); if (denied) return denied;
  try {
    const parsed = recordSchema.safeParse(await req.json());
    if (!parsed.success) return Response.json({error:'记录格式不正确，请检查名称、优先级、日期和跟进内容'},{status:400});
    const item = parsed.data;
    if (JSON.stringify(item).length > 150000) return Response.json({error:'单条记录不超过 150KB'},{status:400});
    const sql = getSql();
    const project = item.kind === 'resource' && item.projectEnabled ? projectFromResource(item) : null;
    const data = JSON.stringify(item);
    const save = item.revision === 0
      ? sql`INSERT INTO records(id,kind,name,data,revision) VALUES (${item.id},${item.kind},${item.name},${data}::jsonb,1) ON CONFLICT(id) DO NOTHING RETURNING revision`
      : sql`UPDATE records SET name=${item.name},data=${data}::jsonb,revision=revision+1,updated_at=now() WHERE id=${item.id} AND revision=${item.revision} AND kind=${item.kind} RETURNING revision`;
    const rows = project ? await sql`
      WITH inserted AS (
        INSERT INTO records(id,kind,name,data,revision)
        SELECT ${item.id},${item.kind},${item.name},${data}::jsonb,1 WHERE ${item.revision}::int = 0
        ON CONFLICT(id) DO NOTHING RETURNING revision
      ), updated AS (
        UPDATE records SET name=${item.name},data=${data}::jsonb,revision=revision+1,updated_at=now()
        WHERE id=${item.id} AND kind=${item.kind} AND revision=${item.revision} AND ${item.revision}::int > 0
        RETURNING revision
      ), saved AS (SELECT revision FROM inserted UNION ALL SELECT revision FROM updated),
      created_project AS (
        INSERT INTO records(id,kind,name,data,revision)
        SELECT ${project.id},${project.kind},${project.name},${JSON.stringify(project)}::jsonb,1 FROM saved
        ON CONFLICT(id) DO NOTHING
      )
      SELECT revision FROM saved
    ` : await save;
    if (!rows.length) return Response.json({error:'这条记录已被更新，请刷新后再编辑；当前输入仍然保留。'},{status:409});
    return Response.json({record:{...item,revision:rows[0].revision}});
  } catch (err) {
    console.error('[api/records POST]', err);
    return Response.json({error:'保存失败，请重试。当前输入已保留。'},{status:503});
  }
}

export async function DELETE(req: Request) {
  const denied = await requireApiAccess(req); if (denied) return denied;
  try {
    const {id,revision} = await req.json();
    if (typeof id !== 'string' || !Number.isInteger(revision) || revision < 1) return Response.json({error:'记录格式不正确'},{status:400});
    const rows = await getSql()`DELETE FROM records WHERE id=${id} AND revision=${revision} RETURNING id`;
    if (!rows.length) return Response.json({error:'记录已变更，请刷新后再试'},{status:409});
    return Response.json({ok:true});
  } catch (err) {
    console.error('[api/records DELETE]', err);
    return Response.json({error:'删除失败'},{status:503});
  }
}
