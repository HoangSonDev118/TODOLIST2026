import { sql } from "../../../../lib/database";
import type { ScheduleScope } from "../../../../schedule/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_IMAGES_PER_TASK = 5;
const MAX_IMAGE_SIZE_BYTES = 10 * 1024 * 1024; // 10MB

type ImageRow = { id: number; task_id: number; scope_key: string; image_url: string; created_at: string };

function getScopeKey(scope: ScheduleScope | undefined, ownerId: number | null): string | null {
  if (scope === "COMPANY") return "COMPANY";
  if (scope === "USER" && Number.isSafeInteger(ownerId) && (ownerId as number) > 0) {
    return `USER:${ownerId}`;
  }
  return null;
}

// =====================================================
// MIGRATION: Force recreate table with correct schema
// This runs ONCE to fix the old 'image_data' column issue
// =====================================================
let migrationDone = false;

async function migrateTable(): Promise<void> {
  if (migrationDone) return;
  
  try {
    // Check current columns
    const tableInfo = await sql`
      SELECT column_name FROM information_schema.columns 
      WHERE table_name = 'schedule_task_images'
    ` as Array<{ column_name: string }>;
    
    const columns = tableInfo.map(r => r.column_name);
    console.log('[Images] Current columns:', columns);
    
    const hasImageData = columns.includes('image_data');
    const hasImageUrl = columns.includes('image_url');
    
    // If table has the OLD 'image_data' column, ALWAYS recreate
    // Also recreate if table is missing 'image_url'
    if (hasImageData || (tableInfo.length > 0 && !hasImageUrl)) {
      console.log('[Images] WRONG SCHEMA DETECTED! Dropping and recreating table...', { hasImageData, hasImageUrl });
      
      // Drop the old table completely
      await sql`DROP TABLE IF EXISTS schedule_task_images CASCADE`;
      console.log('[Images] Old table dropped.');
      
      // Create new table with correct schema (ONLY image_url, NO image_data)
      await sql`
        CREATE TABLE schedule_task_images (
          id BIGSERIAL PRIMARY KEY,
          scope_key TEXT NOT NULL,
          task_id BIGINT NOT NULL,
          image_url TEXT NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          FOREIGN KEY (scope_key, task_id) REFERENCES schedule_task_entries(scope_key, id) ON DELETE CASCADE
        )
      `;
      console.log('[Images] New table created with image_url column.');
      
      // Verify the new schema
      const verify = await sql`
        SELECT column_name FROM information_schema.columns 
        WHERE table_name = 'schedule_task_images'
      ` as Array<{ column_name: string }>;
      console.log('[Images] Verified columns:', verify.map(r => r.column_name));
    } else if (tableInfo.length === 0) {
      // Table doesn't exist at all
      await sql`
        CREATE TABLE schedule_task_images (
          id BIGSERIAL PRIMARY KEY,
          scope_key TEXT NOT NULL,
          task_id BIGINT NOT NULL,
          image_url TEXT NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          FOREIGN KEY (scope_key, task_id) REFERENCES schedule_task_entries(scope_key, id) ON DELETE CASCADE
        )
      `;
      console.log('[Images] New table created.');
    }
    
    // Create index
    await sql`CREATE INDEX IF NOT EXISTS schedule_task_images_task_idx ON schedule_task_images(scope_key, task_id, created_at ASC)`;
    
    migrationDone = true;
    console.log('[Images] Migration completed.');
  } catch (error) {
    console.error('[Images] Migration error:', error);
    migrationDone = false; // Allow retry
    throw error;
  }
}

// Debug/Force-migration endpoint
export async function PATCH() {
  try {
    migrationDone = false; // Reset flag to force re-migration
    await migrateTable();
    
    // Return current table info
    const tableInfo = await sql`
      SELECT column_name, data_type, is_nullable 
      FROM information_schema.columns 
      WHERE table_name = 'schedule_task_images'
      ORDER BY ordinal_position
    ` as Array<{ column_name: string; data_type: string; is_nullable: string }>;
    
    return Response.json({ 
      success: true, 
      message: 'Table migrated successfully',
      columns: tableInfo 
    });
  } catch (error) {
    return Response.json({ 
      error: error instanceof Error ? error.message : 'Migration failed' 
    }, { status: 500 });
  }
}

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const scope = params.get("scope") as ScheduleScope | null;
  const ownerId = params.has("ownerId") ? Number(params.get("ownerId")) : null;
  const taskId = params.has("taskId") ? Number(params.get("taskId")) : null;

  const scopeKey = getScopeKey(scope ?? undefined, ownerId);
  if (!scopeKey || !Number.isSafeInteger(taskId) || (taskId as number) < 1) {
    return Response.json({ error: "Invalid parameters." }, { status: 400 });
  }

  await migrateTable();
  const rows = (await sql`SELECT id, task_id, scope_key, image_url, created_at FROM schedule_task_images WHERE scope_key = ${scopeKey} AND task_id = ${taskId} ORDER BY created_at ASC`) as ImageRow[];
  
  const images = rows.map((row) => ({
    id: Number(row.id),
    imageUrl: row.image_url,
    createdAt: new Date(row.created_at).toISOString(),
  }));

  return Response.json(images, { headers: { "Cache-Control": "no-store" } });
}

export async function POST(request: Request) {
  let body: { scope?: ScheduleScope; ownerId?: number | null; taskId?: number; imageUrl?: string };
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON body." }, { status: 400 });
  }

  const scopeKey = getScopeKey(body.scope, body.ownerId ?? null);
  if (!scopeKey || !Number.isSafeInteger(body.taskId) || (body.taskId as number) < 1 || !body.imageUrl) {
    return Response.json({ error: "Invalid parameters." }, { status: 400 });
  }

  // Validate Cloudinary URL
  const imageUrl = body.imageUrl;
  if (!imageUrl.startsWith("https://res.cloudinary.com/") && !imageUrl.startsWith("https://media.cloudinary.com/")) {
    return Response.json({ error: "Invalid image URL. Must be a Cloudinary URL." }, { status: 400 });
  }

  await migrateTable();

  // Check current image count
  const countRows = (await sql`SELECT COUNT(*)::integer AS count FROM schedule_task_images WHERE scope_key = ${scopeKey} AND task_id = ${body.taskId}`) as Array<{ count: number }>;
  const currentCount = countRows[0]?.count ?? 0;
  if (currentCount >= MAX_IMAGES_PER_TASK) {
    return Response.json({ error: `Maximum ${MAX_IMAGES_PER_TASK} images per task.` }, { status: 400 });
  }

  try {
    // Verify task exists before inserting (better error message)
    const taskCheck = await sql`SELECT id FROM schedule_task_entries WHERE scope_key = ${scopeKey} AND id = ${body.taskId} LIMIT 1`;
    if ((taskCheck as Array<{ id: number }>).length === 0) {
      console.error("[Images API] Task not found for image save:", { scopeKey, taskId: body.taskId });
      return Response.json({ 
        error: `Task không tồn tại (scope_key: ${scopeKey}, task_id: ${body.taskId}). Vui lòng tải lại trang.` 
      }, { status: 404 });
    }

    const rows = (await sql`INSERT INTO schedule_task_images (scope_key, task_id, image_url) VALUES (${scopeKey}, ${body.taskId}, ${imageUrl}) RETURNING id, task_id, image_url, created_at`) as ImageRow[];
    const savedImage = rows[0];
    if (!savedImage) {
      return Response.json({ error: "Failed to save image." }, { status: 500 });
    }
    console.log("[Images API] Image saved successfully:", { id: savedImage.id, taskId: body.taskId, scopeKey });
    return Response.json({
      id: Number(savedImage.id),
      imageUrl: savedImage.image_url,
      createdAt: new Date(savedImage.created_at).toISOString(),
    });
  } catch (error) {
    console.error("[Images API] Error saving image:", { 
      scopeKey, 
      taskId: body.taskId, 
      error: error instanceof Error ? error.message : String(error) 
    });
    if (error instanceof Error && /foreign key/i.test(error.message)) {
      return Response.json({ error: "Task không tồn tại hoặc đã bị xóa. Vui lòng tải lại trang." }, { status: 404 });
    }
    return Response.json({ 
      error: `Lỗi database: ${error instanceof Error ? error.message : "Unknown error"}` 
    }, { status: 500 });
  }
}

export async function DELETE(request: Request) {
  const params = new URL(request.url).searchParams;
  const scope = params.get("scope") as ScheduleScope | null;
  const ownerId = params.has("ownerId") ? Number(params.get("ownerId")) : null;
  const imageId = params.has("imageId") ? Number(params.get("imageId")) : null;

  const scopeKey = getScopeKey(scope ?? undefined, ownerId);
  if (!scopeKey || !Number.isSafeInteger(imageId) || (imageId as number) < 1) {
    return Response.json({ error: "Invalid parameters." }, { status: 400 });
  }

  await migrateTable();
  const result = await sql`DELETE FROM schedule_task_images WHERE scope_key = ${scopeKey} AND id = ${imageId}`;
  
  // @ts-expect-error - rowCount is available on the result
  if (result.rowCount === 0) {
    return Response.json({ error: "Image not found." }, { status: 404 });
  }

  return Response.json({ success: true });
}
