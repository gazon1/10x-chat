/**
 * The graph of the remediation plan — the one operation that reads a plan.
 *
 * The plan is a list of items with dependencies, and the two things the
 * pipeline asks of it are the same thing: does the graph hold, and in what
 * order does it land. This module is that operation, so the check and the
 * order cannot disagree about what a valid plan is.
 */

import type { ReviewImprovement } from '../types.js';

/**
 * The graph of the plan — one operation, so that the check of the graph and
 * the order of the plan cannot disagree about what a valid plan is.
 *
 * 1. the items whose id more than one item uses are dropped;
 * 2. an item that depends on itself or on an item that is not in the plan is
 *    dropped;
 * 3. the items of a cycle are dropped;
 * 4. the items that waited for a dropped item are dropped as well;
 * 5. the survivors are returned in the order of their dependencies.
 *
 * The steps are repeated until nothing is dropped: the length of a chain of
 * dependencies is not a limit — a plan of a hundred items that wait for
 * another one is as readable as a plan of two, and an arbitrary bound would
 * throw away a correct plan because of its length.
 *
 * A dependency names the items by their id, so the graph is readable whatever
 * the titles are: the title is a text for a reader and two items may carry
 * the same one, while the id names one item. A plan that breaks that rule is
 * reported and the offending items are dropped: a dependency on an item nobody
 * can name does not order anything, and an item that depends on itself cannot
 * land at all.
 */
export function planGraph(items: readonly ReviewImprovement[]): {
  items: ReviewImprovement[];
  invalid: string[];
} {
  const invalid: string[] = [];
  let current = [...items];
  // Every pass drops at least one item, so the loop ends — a plan that drops
  // nothing is a plan that holds.
  for (;;) {
    const counts = new Map<string, number>();
    for (const item of current) counts.set(item.id, (counts.get(item.id) ?? 0) + 1);

    const dropped = new Set<string>();
    const reasons = new Map<string, string>();
    const drop = (id: string, reason: string): void => {
      if (dropped.has(id)) return;
      dropped.add(id);
      reasons.set(id, reason);
    };

    for (const item of current) {
      if ((counts.get(item.id) ?? 0) > 1) {
        drop(item.id, 'the id is used by more than one item');
      }
      for (const dependency of item.dependsOn ?? []) {
        if (dependency === item.id) {
          drop(item.id, 'the item depends on itself');
        } else if (!counts.has(dependency)) {
          drop(item.id, `the item depends on "${dependency}", which is not an item of the plan`);
        }
      }
    }

    const survivors = current.filter((item) => !dropped.has(item.id));
    for (const id of cycleIds(survivors)) {
      drop(id, 'the dependencies of the item form a cycle');
    }
    // The items of a cycle leave the plan with the ones that do not hold.
    const kept = survivors.filter((item) => !dropped.has(item.id));
    if (dropped.size === 0) {
      current = kept;
      break;
    }

    for (const [id, reason] of reasons) {
      const item = current.find((entry) => entry.id === id);
      const title = item ? ` ("${item.title}")` : '';
      invalid.push(`recommendations: the item "${id}"${title} was dropped — ${reason}`);
    }
    current = kept;
  }

  // The order of the survivors — and the guarantee that it is one: an item
  // that cannot land is dropped and named, never placed as it is.
  const ordered = orderOfPlan(current);
  if (ordered.length !== current.length) {
    const placed = new Set(ordered.map((item) => item.id));
    for (const item of current) {
      if (placed.has(item.id)) continue;
      invalid.push(
        `recommendations: the item "${item.id}" ("${item.title}") was dropped — the dependencies of the item form a cycle`,
      );
    }
  }
  return { items: ordered, invalid };
}

/**
 * The order of the items of a plan that holds.
 *
 * An item comes after the items it depends on: the dependencies decide the
 * order, and the original array order is the stable tie-breaker between
 * independent items.
 */
function orderOfPlan(items: readonly ReviewImprovement[]): ReviewImprovement[] {
  const byId = new Map<string, ReviewImprovement>();
  for (const item of items) {
    if (!byId.has(item.id)) byId.set(item.id, item);
  }
  const placed = new Set<string>();
  const ordered: ReviewImprovement[] = [];
  const remaining = items.map((item, index) => ({ item, index }));
  while (remaining.length > 0) {
    const ready = remaining.filter(({ item }) =>
      (item.dependsOn ?? []).every((id) => !byId.has(id) || placed.has(id)),
    );
    // Nothing is ready: the items that are left wait for each other. The graph
    // has already dropped the cycles, so this is the last guard — and the
    // items that are left out are named by the caller.
    if (ready.length === 0) break;
    // Independent ready items keep their original order.
    ready.sort((a, b) => a.index - b.index);
    for (const entry of ready) {
      ordered.push(entry.item);
      placed.add(entry.item.id);
      remaining.splice(remaining.indexOf(entry), 1);
    }
  }
  return ordered;
}

/**
 * Check the graph of the plan once more — after the grounding.
 *
 * The grounding removes items: an item that names a finding the review does
 * not have leaves the plan, and the items that waited for it are left with a
 * dependency on nothing. The graph is checked again here: an unknown
 * dependency, a self-dependency and a cycle are found, and the offending
 * items are dropped and named — a plan never points at an item that is not
 * there.
 */
export function reconcilePlan(items: readonly ReviewImprovement[]): {
  items: ReviewImprovement[];
  invalid: string[];
} {
  return planGraph([...items]);
}

/**
 * The required work of the plan that the confirmed findings do not support.
 *
 * The priority of an item says how urgent it is, and `REQUIRED` means one
 * thing: the item is the fix of a **confirmed** finding. The link is
 * explicit — an item names the findings it fixes in `findingIds` — and an
 * item that claims to be required and names no confirmed finding is not
 * required work: it is an improvement nobody is blocked by, and it is demoted
 * instead of standing in the way of the change.
 *
 * An item that names a finding the review does not have is refused: the plan
 * would point at something that does not exist.
 *
 * The demotion is never silent: the titles of the demoted items are returned
 * with the plan, and the report names them.
 *
 * The ids are compared exactly. A substring of a title is not a link: the
 * title is a text, and the id of a finding may appear in it by accident.
 */
export function groundRequirements(
  items: readonly ReviewImprovement[],
  findings: { readonly known: readonly string[]; readonly confirmed: readonly string[] },
): { items: ReviewImprovement[]; demoted: string[]; unknown: string[] } {
  const demoted: string[] = [];
  const unknown: string[] = [];
  const known = new Set(findings.known);
  const confirmed = new Set(findings.confirmed);
  const grounded: ReviewImprovement[] = [];
  for (const item of items) {
    const ids = item.findingIds ?? [];
    if (ids.some((id) => !known.has(id))) {
      unknown.push(item.title);
      continue;
    }
    if (item.priority !== 'REQUIRED') {
      grounded.push(item);
      continue;
    }
    if (!ids.some((id) => confirmed.has(id))) {
      demoted.push(item.title);
      grounded.push({ ...item, priority: 'RECOMMENDED' });
      continue;
    }
    grounded.push(item);
  }
  return { items: grounded, demoted, unknown };
}

/**
 * The plan in the order of its dependencies.
 *
 * An item comes after the items it depends on: the dependencies decide the
 * order, and the original array order is the stable tie-breaker between
 * independent items. An item whose dependency is not in the plan — the graph
 * of the plan has already refused it — is placed as it is, and never blocks
 * the items that come after it.
 *
 * The graph of the plan is the same operation that validates it: an item that
 * does not hold never gets an order, and a plan that cannot be read is empty
 * instead of being an order that only looks like one.
 */
export function orderPlan(items: readonly ReviewImprovement[]): ReviewImprovement[] {
  return planGraph(items).items;
}

/**
 * The ids of the items that depend on each other in a cycle.
 *
 * A cycle is a set of items that wait for each other: none of them can land
 * first. The items of the cycle are named, and the plan drops them.
 */ function cycleIds(items: ReviewImprovement[]): string[] {
  const byId = new Map(items.map((item) => [item.id, item]));
  const state = new Map<string, 'visiting' | 'done'>();
  const cycles = new Set<string>();

  const visit = (id: string, stack: string[]): void => {
    state.set(id, 'visiting');
    stack.push(id);
    for (const dependency of byId.get(id)?.dependsOn ?? []) {
      if (!byId.has(dependency)) continue;
      if (state.get(dependency) === 'visiting') {
        for (const member of stack.slice(stack.indexOf(dependency))) cycles.add(member);
      } else if (state.get(dependency) === undefined) {
        visit(dependency, stack);
      }
    }
    stack.pop();
    state.set(id, 'done');
  };

  for (const item of items) {
    if (state.get(item.id) === undefined) visit(item.id, []);
  }
  return [...cycles];
}
