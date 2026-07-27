// Return the first argument that is not `undefined`. Used pervasively to accept
// both snake_case and camelCase request-body keys. Moved verbatim from index.js
// (routes phase) so routers can import it without cycling through index.js.
export const pickFirstDefined = (...values) => values.find((value) => value !== undefined);
