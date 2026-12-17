// Closed vocabulary shared by the offline form, provider and assertion layer.
const fields = new Map([["colour", ["blue", "green"]], ["shape", ["circle", "square"]]]);
export function reviewFixture(claims) {
  const facts = new Map();
  for (const [key, value] of claims) {
    if (!fields.get(key)?.includes(value) || (facts.has(key) && facts.get(key) !== value))
      throw new Error("Profile needs owner review");
    facts.set(key, value);
  }
  return Object.freeze({read: key => facts.get(key) ?? null});
}
export const fixtureProfile = reviewFixture([["colour","blue"], ["shape","square"]]);
