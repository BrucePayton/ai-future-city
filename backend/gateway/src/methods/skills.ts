import type { PgPool } from "../db/client.js";
import { DEFAULT_TENANT_ID } from "../tenant-context.js";
// 定价类型
export type PricingType = "fixed" | "hourly" | "negotiable";

export interface SkillPricing {
  type: PricingType;
  amount?: number; // 固定价格
  rate?: number; // 小时费率
  minHours?: number; // 最低小时数
  currency?: string; // 货币，默认 ETH
  description?: string;
}

// 技能状态
export type SkillStatus = "draft" | "published" | "archived";

// 技能统计
export interface SkillStats {
  viewCount: number;
  salesCount: number;
  avgRating: number;
  totalEarnings: number;
}

// 技能/服务
export interface Skill {
  id: string;
  tenantId: string;
  ownerId: string;
  name: string;
  description: string;
  category: string;
  pricing: SkillPricing;
  commissionRate: number;
  status: SkillStatus;
  stats: SkillStats;
  tags: string[];
  createdAt: Date;
  updatedAt: Date;
}

// 技能创建/更新输入
export interface SkillInput {
  name: string;
  description?: string;
  category?: string;
  pricing?: SkillPricing;
  commissionRate?: number;
  tags?: string[];
}

export interface SkillListQuery {
  category?: string;
  status?: SkillStatus;
  ownerId?: string;
  search?: string;
  sortBy?: "createdAt" | "price" | "salesCount" | "avgRating";
  sortOrder?: "asc" | "desc";
  limit?: number;
  offset?: number;
}

export function createSkillMethods(pool: PgPool, tenantId = DEFAULT_TENANT_ID) {
  return {
    /** 创建技能 */
    "skills.create": async (params: unknown) => {
      const input = params as SkillInput & { ownerId: string };

      if (!input.name || !input.ownerId) {
        throw new Error("name and ownerId are required");
      }

      const result = await pool.query(
        `INSERT INTO skills (tenant_id, owner_id, name, description, category, pricing, commission_rate, tags, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'draft')
         RETURNING *`,
        [
          tenantId,
          input.ownerId,
          input.name,
          input.description || "",
          input.category || "general",
          JSON.stringify(input.pricing || { type: "fixed", amount: 0 }),
          input.commissionRate ?? 0.1,
          input.tags || [],
        ],
      );

      return mapSkillRow(result.rows[0]);
    },

    /** 获取技能列表 */
    "skills.list": async (params: unknown) => {
      const query = params as SkillListQuery;

      let sql =
        "SELECT * FROM skills WHERE tenant_id = $1 AND status != 'archived'";
      const queryParams: unknown[] = [tenantId];
      let paramIndex = 2;

      if (query.category) {
        sql += ` AND category = $${paramIndex++}`;
        queryParams.push(query.category);
      }

      if (query.status) {
        sql += ` AND status = $${paramIndex++}`;
        queryParams.push(query.status);
      }

      if (query.ownerId) {
        sql += ` AND owner_id = $${paramIndex++}`;
        queryParams.push(query.ownerId);
      }

      if (query.search) {
        sql += ` AND (name ILIKE $${paramIndex} OR description ILIKE $${paramIndex})`;
        queryParams.push(`%${query.search}%`);
        paramIndex++;
      }

      // 排序
      const sortColumn =
        {
          createdAt: "created_at",
          price: "(pricing->>'amount')::numeric",
          salesCount: "sales_count",
          avgRating: "avg_rating",
        }[query.sortBy || "createdAt"] || "created_at";

      const sortOrder = query.sortOrder === "asc" ? "ASC" : "DESC";
      sql += ` ORDER BY ${sortColumn} ${sortOrder}`;

      // 分页
      const limit = query.limit || 20;
      const offset = query.offset || 0;
      sql += ` LIMIT $${paramIndex++} OFFSET $${paramIndex++}`;
      queryParams.push(limit, offset);

      const result = await pool.query(sql, queryParams);

      // 获取总数
      let countSql = "SELECT COUNT(*) FROM skills WHERE tenant_id = $1";
      const countParams: unknown[] = [tenantId];
      let countIndex = 2;

      if (query.category) {
        countSql += ` AND category = $${countIndex++}`;
        countParams.push(query.category);
      }
      if (query.status) {
        countSql += ` AND status = $${countIndex++}`;
        countParams.push(query.status);
      }
      if (query.ownerId) {
        countSql += ` AND owner_id = $${countIndex++}`;
        countParams.push(query.ownerId);
      }
      if (query.search) {
        countSql += ` AND (name ILIKE $${countIndex} OR description ILIKE $${countIndex})`;
        countParams.push(`%${query.search}%`);
      }

      const countResult = await pool.query(countSql, countParams);
      const total = parseInt(countResult.rows[0].count, 10);

      return {
        items: result.rows.map(mapSkillRow),
        total,
        limit,
        offset,
      };
    },

    /** 获取技能详情 */
    "skills.get": async (params: unknown) => {
      const { id } = params as { id: string };

      if (!id) {
        throw new Error("skill id is required");
      }

      const result = await pool.query(
        "SELECT * FROM skills WHERE id = $1 AND tenant_id = $2",
        [id, tenantId],
      );

      if (result.rows.length === 0) {
        throw new Error("Skill not found");
      }

      // 增加浏览量
      await pool.query(
        "UPDATE skills SET view_count=view_count+1 WHERE id = $1",
        [id],
      );

      return mapSkillRow(result.rows[0]);
    },

    /** 更新技能 */
    "skills.update": async (params: unknown) => {
      const { id, ...updates } = params as SkillInput & { id: string };

      if (!id) {
        throw new Error("skill id is required");
      }

      const setClauses: string[] = [];
      const queryParams: unknown[] = [];
      let paramIndex = 1;

      if (updates.name !== undefined) {
        setClauses.push(`name = $${paramIndex++}`);
        queryParams.push(updates.name);
      }
      if (updates.description !== undefined) {
        setClauses.push(`description = $${paramIndex++}`);
        queryParams.push(updates.description);
      }
      if (updates.category !== undefined) {
        setClauses.push(`category = $${paramIndex++}`);
        queryParams.push(updates.category);
      }
      if (updates.pricing !== undefined) {
        setClauses.push(`pricing = $${paramIndex++}`);
        queryParams.push(JSON.stringify(updates.pricing));
      }
      if (updates.commissionRate !== undefined) {
        setClauses.push(`commission_rate = $${paramIndex++}`);
        queryParams.push(updates.commissionRate);
      }
      if (updates.tags !== undefined) {
        setClauses.push(`tags = $${paramIndex++}`);
        queryParams.push(updates.tags);
      }

      if (setClauses.length === 0) {
        throw new Error("No fields to update");
      }

      setClauses.push(`updated_at = NOW()`);
      queryParams.push(id);

      const result = await pool.query(
        `UPDATE skills SET ${setClauses.join(", ")} WHERE id = $${paramIndex} AND tenant_id = $${paramIndex + 1} RETURNING *`,
        [...queryParams, tenantId],
      );

      if (result.rows.length === 0) {
        throw new Error("Skill not found");
      }

      return mapSkillRow(result.rows[0]);
    },

    /** 发布/下架技能 */
    "skills.setStatus": async (params: unknown) => {
      const { id, status } = params as { id: string; status: SkillStatus };

      if (!id || !status) {
        throw new Error("id and status are required");
      }

      if (!["draft", "published", "archived"].includes(status)) {
        throw new Error("Invalid status");
      }

      const result = await pool.query(
        "UPDATE skills SET status = $1, updated_at = NOW() WHERE id = $2 AND tenant_id = $3 RETURNING *",
        [status, id, tenantId],
      );

      if (result.rows.length === 0) {
        throw new Error("Skill not found");
      }

      return mapSkillRow(result.rows[0]);
    },
  };
}
function mapSkillRow(row: Record<string, unknown>): Skill {
  return {
    id: row.id as string,
    tenantId: row.tenant_id as string,
    ownerId: row.owner_id as string,
    name: row.name as string,
    description: row.description as string,
    category: row.category as string,
    pricing: row.pricing as unknown as Skill["pricing"],
    commissionRate: parseFloat(row.commission_rate as string),
    status: row.status as SkillStatus,
    stats: {
      viewCount: Number(row.view_count),
      salesCount: Number(row.sales_count),
      avgRating: Number(row.avg_rating),
      totalEarnings: Number(row.total_earnings),
    },
    tags: row.tags as unknown as string[],
    createdAt: new Date(row.created_at as string),
    updatedAt: new Date(row.updated_at as string),
  };
}
