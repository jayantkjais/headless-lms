"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { propertyOf, stringOf } = require("./endpoints.cjs");

const PAGING = new Set(["page", "pageSize", "search", "sort"]);
const IDENTITY = ["id", "key"];

const specs = new Map();

function readSpec(file) {
  if (!specs.has(file)) {
    specs.set(file, JSON.parse(fs.readFileSync(file, "utf8")));
  }
  return specs.get(file);
}

function resolve(node, spec) {
  let current = node;
  while (current && typeof current.$ref === "string") {
    current = current.$ref
      .replace(/^#\//, "")
      .split("/")
      .reduce((at, key) => at?.[key.replace(/~1/g, "/").replace(/~0/g, "~")], spec);
  }
  return current;
}

function variantsOf(schema, spec) {
  const resolved = resolve(schema, spec);
  if (!resolved) {
    return [];
  }
  const nested = resolved.anyOf ?? resolved.oneOf ?? resolved.allOf;
  return nested ? nested.flatMap((one) => variantsOf(one, spec)) : [resolved];
}

function fieldsOf(schema, spec) {
  return variantsOf(schema, spec).flatMap((variant) => Object.entries(variant.properties ?? {}));
}

function fieldsNamed(fields, names) {
  return fields.filter(([name]) => names.includes(name)).map(([, schema]) => schema);
}

function scalarsOf(schema, spec) {
  return variantsOf(schema, spec).flatMap((variant) => {
    if (variant.type === "array") {
      return scalarsOf(variant.items, spec);
    }
    return variant.type === "object" || variant.type === "null" ? [] : [variant];
  });
}

function comparableOf(schema, spec) {
  const scalars = scalarsOf(schema, spec);
  return scalars.length > 0
    ? scalars
    : variantsOf(schema, spec)
        .filter((variant) => variant.type === "object")
        .flatMap((variant) => fieldsNamed(Object.entries(variant.properties ?? {}), IDENTITY))
        .flatMap((identity) => scalarsOf(identity, spec));
}

function typeOf(scalar) {
  return scalar.type === "integer" ? "number" : scalar.type;
}

function valuesOf(scalars) {
  return scalars.flatMap((scalar) =>
    "const" in scalar ? [scalar.const] : (scalar.enum ?? []).filter((value) => value !== null),
  );
}

function takesValuesOf(parameter, fields, spec) {
  const given = scalarsOf(parameter.schema, spec);
  const held = fields.flatMap((field) => comparableOf(field, spec));
  if (!given.some((one) => held.some((other) => typeOf(one) === typeOf(other)))) {
    return false;
  }
  const known = valuesOf(held);
  return known.length === 0 || valuesOf(given).every((value) => known.includes(value));
}

function candidateFields(name, row, spec) {
  const fields = fieldsOf(row, spec);
  const joined = fields
    .map(([, schema]) => variantsOf(schema, spec))
    .filter((variants) => variants.every((variant) => variant.type !== "array"))
    .map((variants) =>
      fieldsNamed(
        variants.flatMap((variant) => Object.entries(variant.properties ?? {})),
        [name],
      ),
    );
  return [
    fieldsNamed(fields, [name]),
    fieldsNamed(fields, [`${name}s`]),
    fieldsNamed(fields, [name.replace(/s$/, "")]),
    name.endsWith("Id") ? fieldsNamed(fields, [name.slice(0, -"Id".length)]) : [],
    ...joined,
  ];
}

function isField(parameter, row, spec) {
  return candidateFields(parameter.name, row, spec).some((fields) =>
    takesValuesOf(parameter, fields, spec),
  );
}

function rowOf(operation, spec) {
  const response = resolve(operation.responses?.["200"], spec);
  const body = resolve(response?.content?.["application/json"]?.schema, spec);
  if (body?.type === "array") {
    return body.items;
  }
  const rows = resolve(body?.properties?.rows, spec);
  return rows?.type === "array" ? rows.items : null;
}

function filtersOf(operation, spec) {
  return (operation.parameters ?? [])
    .map((parameter) => resolve(parameter, spec))
    .filter((parameter) => parameter.in === "query" && !PAGING.has(parameter.name));
}

function routeOf(call) {
  const { callee } = call;
  const [definition] = call.arguments;
  if (
    callee.type !== "MemberExpression" ||
    callee.computed ||
    callee.property.name !== "route" ||
    definition?.type !== "ObjectExpression" ||
    stringOf(propertyOf(definition, "method"))?.toUpperCase() !== "GET"
  ) {
    return null;
  }
  const querystring = propertyOf(propertyOf(definition, "schema"), "querystring");
  return { url: stringOf(propertyOf(definition, "url")), querystring, node: definition };
}

module.exports = {
  meta: {
    type: "problem",
    docs: {
      description:
        "a list endpoint is filtered only on fields of the resource it returns (docs/api-design.md, rule 6). The rule reads the parameters and the rows from the OpenAPI spec, and leaves out page, pageSize, search and sort.",
    },
    schema: [
      {
        type: "object",
        properties: {
          spec: { type: ["string", "object"] },
          exceptions: {
            type: "array",
            items: {
              type: "object",
              properties: {
                url: { type: "string" },
                parameters: {
                  type: "array",
                  items: { type: "string" },
                  minItems: 1,
                  uniqueItems: true,
                },
                reason: { type: "string", minLength: 1 },
              },
              required: ["url", "parameters", "reason"],
              additionalProperties: false,
            },
          },
        },
        required: ["spec"],
        additionalProperties: false,
      },
    ],
    messages: {
      notAField:
        "GET {{url}} filters on `{{parameter}}`, which is not a field of the resource it lists. A list is filtered on its resource, and what one screen needs is worked out in the app (docs/api-design.md, rule 6).",
      unused:
        "GET {{url}} no longer needs its exception for `{{parameter}}`. Remove it from .eslintrc.cjs.",
      notInSpec:
        "GET {{url}} takes query parameters and is not in the OpenAPI spec, so its filters cannot be checked. Run pnpm gen:sdk.",
    },
  },
  create(context) {
    const { spec: source, exceptions = [] } = context.options[0];
    const spec =
      typeof source === "string"
        ? readSpec(path.resolve(context.cwd ?? process.cwd(), source))
        : source;
    return {
      CallExpression(call) {
        const route = routeOf(call);
        if (!route) {
          return;
        }
        const url = route.url ?? "?";
        const operation = spec.paths?.[url.replace(/:(\w+)/g, "{$1}")]?.get;
        if (!operation) {
          if (route.querystring) {
            context.report({ node: route.querystring, messageId: "notInSpec", data: { url } });
          }
          return;
        }
        const row = rowOf(operation, spec);
        const broken = row
          ? filtersOf(operation, spec)
              .filter((parameter) => !isField(parameter, row, spec))
              .map((parameter) => parameter.name)
          : [];
        const excepted = exceptions
          .filter((exception) => exception.url === url)
          .flatMap((exception) => exception.parameters);
        const node = route.querystring ?? route.node;
        for (const parameter of broken.filter((name) => !excepted.includes(name))) {
          context.report({ node, messageId: "notAField", data: { url, parameter } });
        }
        for (const parameter of excepted.filter((name) => !broken.includes(name))) {
          context.report({ node, messageId: "unused", data: { url, parameter } });
        }
      },
    };
  },
};
