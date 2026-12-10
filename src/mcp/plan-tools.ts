import { z } from 'zod';
import { createPlanSchema, updatePlanSchema } from '../platform/plan-schema';
import { createPlanService } from '../platform/plans';
import { pageResult, pageSchema, type ToolRegistry } from './tools';

const id = z.uuid().toLowerCase().describe('Your recurring plan ID');

export function registerPlanTools(
  { read, write }: ToolRegistry,
  deps: Parameters<typeof createPlanService>[0],
) {
  const plans = createPlanService(deps);
  read(
    'plans_list',
    'List your recurring fund ledger plans.',
    pageSchema,
    async ({ limit, offset }, userId) =>
      pageResult(await plans.list(userId, { offset, limit: limit + 1 }), limit, offset),
  );
  write(
    'plan_create',
    'Create a recurring plan that records scheduled fund buys in your ledger.',
    createPlanSchema.safeExtend({
      frequencyDay: createPlanSchema.shape.frequencyDay.describe(
        'Omit for daily. Use ISO weekday 1..7 for weekly or day 1..31 for monthly.',
      ),
    }),
    (input, pat, tx) => createPlanService({ ...deps, db: tx }).create(pat.userId, input),
    { destructiveHint: false, openWorldHint: true },
  );
  write(
    'plan_update',
    'Edit your recurring plan. Set active to false to pause, or true to resume.',
    updatePlanSchema.safeExtend({ id }),
    ({ id, ...input }, pat, tx) =>
      createPlanService({ ...deps, db: tx }).update(pat.userId, id, input),
    { destructiveHint: true, openWorldHint: true },
  );
  write(
    'plan_remove',
    'Remove one of your recurring plans while preserving existing ledger trades.',
    z.strictObject({ id }),
    async ({ id }, pat, tx) => {
      await createPlanService({ ...deps, db: tx }).remove(pat.userId, id);
      return { removed: true };
    },
    { destructiveHint: true },
  );
}
