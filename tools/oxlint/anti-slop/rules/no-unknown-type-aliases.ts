// no fix
import { defineRule, type ESTree } from "@oxlint/plugins";
import type { RuleExample } from "#tools/oxlint/rule-examples.ts";
import { lexicalTypeParameterNames } from "../shared.ts";
import {
  createTypeAliasEnvironment,
  hasVisibleTypeBinding,
  resolvedTypeMatches,
  type TypeAliasEnvironment,
  typeReferenceName,
} from "../types.ts";

type DeclaredType = ESTree.TSInterfaceDeclaration | ESTree.TSTypeAliasDeclaration;

interface Outward {
  readonly property: (member: ESTree.TSPropertySignature) => boolean;
  readonly reference: (reference: ESTree.TSTypeReference) => void;
}

const CONTAINER_SLOTS = new Map([
  ["Array", 0],
  ["ReadonlyArray", 0],
  ["Promise", 0],
  ["PromiseLike", 0],
  ["Map", 1],
  ["ReadonlyMap", 1],
  ["WeakMap", 1],
]);

const ownMembers = (declared: DeclaredType): readonly ESTree.TSSignature[] =>
  declared.type === "TSInterfaceDeclaration"
    ? declared.body.body
    : declared.typeAnnotation.type === "TSTypeLiteral"
      ? declared.typeAnnotation.members
      : [];

const memberName = (member: ESTree.TSPropertySignature): string | null =>
  member.computed
    ? null
    : member.key.type === "Identifier"
      ? member.key.name
      : member.key.type === "Literal"
        ? String(member.key.value)
        : null;

function tupleElement(element: ESTree.TSTupleElement): ESTree.TSType {
  const written = element.type === "TSNamedTupleMember" ? element.elementType : element;
  return written.type === "TSOptionalType" || written.type === "TSRestType"
    ? written.typeAnnotation
    : written;
}

const isExported = (node: ESTree.Node): boolean =>
  node.parent?.type === "ExportNamedDeclaration" || node.parent?.type === "ExportDefaultDeclaration";

const moduleLocalTypes = (program: ESTree.Program): Map<string, readonly DeclaredType[]> =>
  Map.groupBy(
    program.body.filter(
      (statement): statement is DeclaredType =>
        statement.type === "TSInterfaceDeclaration" || statement.type === "TSTypeAliasDeclaration",
    ),
    (statement) => statement.id.name,
  );

function walkOutward(type: ESTree.TSType, on: Outward): void {
  if (type.type === "TSTypeReference") {
    on.reference(type);
    for (const arg of type.typeArguments?.params ?? []) walkOutward(arg, on);
  } else if (type.type === "TSUnionType" || type.type === "TSIntersectionType") {
    for (const member of type.types) walkOutward(member, on);
  } else if (type.type === "TSArrayType") {
    walkOutward(type.elementType, on);
  } else if (type.type === "TSTypeOperator" || type.type === "TSParenthesizedType") {
    walkOutward(type.typeAnnotation, on);
  } else if (type.type === "TSTupleType") {
    for (const element of type.elementTypes) walkOutward(tupleElement(element), on);
  } else if (type.type === "TSTypeLiteral") {
    walkMembers(type.members, on);
  } else if (type.type === "TSFunctionType") {
    walkOutward(type.returnType.typeAnnotation, on);
  }
}

function walkMembers(members: readonly ESTree.TSSignature[], on: Outward): void {
  for (const member of members) {
    if (member.type === "TSPropertySignature") {
      const type = member.typeAnnotation?.typeAnnotation;
      if (on.property(member) && type !== undefined) walkOutward(type, on);
    } else if (member.type === "TSMethodSignature" || member.type === "TSCallSignatureDeclaration") {
      const returned = member.returnType?.typeAnnotation;
      if (returned !== undefined) walkOutward(returned, on);
    } else if (member.type === "TSIndexSignature") {
      walkOutward(member.typeAnnotation.typeAnnotation, on);
    }
  }
}

const walkDeclared = (declared: DeclaredType, on: Outward): void =>
  declared.type === "TSInterfaceDeclaration"
    ? walkMembers(declared.body.body, on)
    : walkOutward(declared.typeAnnotation, on);

const isPublic = (element: ESTree.PropertyDefinition | ESTree.MethodDefinition): boolean =>
  element.key.type !== "PrivateIdentifier" &&
  element.accessibility !== "private" &&
  element.accessibility !== "protected";

const typedMembers = (members: readonly ESTree.TSSignature[]) =>
  members.flatMap((member) => {
    if (member.type !== "TSPropertySignature" || member.typeAnnotation === null) return [];
    const name = memberName(member);
    return name === "cause" ? [] : [{ key: member.key, name, type: member.typeAnnotation.typeAnnotation }];
  });

const publicFields = (body: ESTree.ClassBody) =>
  body.body.flatMap((el) => {
    if (el.type !== "PropertyDefinition" && el.type !== "TSAbstractPropertyDefinition") return [];
    const type = el.typeAnnotation?.typeAnnotation;
    return !isPublic(el) || type === undefined || el.key.type !== "Identifier" || el.key.name === "cause"
      ? []
      : [{ key: el.key, name: el.key.name, type }];
  });

const resolvesToUnknown = (type: ESTree.TSType, environment: TypeAliasEnvironment): boolean =>
  resolvedTypeMatches(type, environment, (resolved, matches) => {
    if (resolved.type === "TSUnknownKeyword" || resolved.type === "TSAnyKeyword") return true;
    if (resolved.type === "TSParenthesizedType") return matches(resolved.typeAnnotation);
    if (resolved.type === "TSUnionType") return resolved.types.some(matches);
    if (resolved.type === "TSArrayType") return matches(resolved.elementType);
    if (resolved.type === "TSTypeOperator") {
      return resolved.operator === "readonly" && matches(resolved.typeAnnotation);
    }
    if (resolved.type === "TSTupleType") {
      return resolved.elementTypes.some((element) => matches(tupleElement(element)));
    }
    if (resolved.type !== "TSTypeReference") return false;
    const name = typeReferenceName(resolved);
    const slot = name === null ? undefined : CONTAINER_SLOTS.get(name);
    const held = slot === undefined ? undefined : resolved.typeArguments?.params[slot];
    return (
      name !== null &&
      held !== undefined &&
      !hasVisibleTypeBinding(name, resolved, environment) &&
      matches(held)
    );
  });

export const noUnknownTypeAliasesRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow named types that resolve to unknown or any: an alias, an exported type's member or class field, a local type an export hands out, or an exported type parameter default.",
      examples: [
        { before: "type Payload = unknown;", after: "type Payload = SolveStarted | SolveFinished;" },
        { before: "type Answer = AnswerFile | unknown;", after: "type Answer = AnswerFile | null;" },
        {
          before: "export interface Request {\n  artifact: unknown;\n}",
          after: "export interface Request {\n  artifact: JsonValue;\n}",
        },
        {
          before:
            "interface Row {\n  readonly held: unknown;\n}\nexport class Table {\n  readonly first: readonly [Row, string] | null = null;\n}",
          after:
            "interface Row {\n  readonly held: number;\n}\nexport class Table {\n  readonly first: readonly [Row, string] | null = null;\n}",
        },
        {
          before: "type Held<Value> = Value | null;\nexport type Payload = Held<unknown>;",
          after: "type Held<Value> = Value | null;\nexport type Payload = Held<SolveStarted>;",
        },
      ] satisfies RuleExample[],
    },
    messages: {
      unknownAlias:
        "Type alias `{{alias}}` hides `unknown`. Keep `unknown` explicit at the parsing boundary or on an allowed `cause` field; otherwise use the parsed owner type.",
      unknownMember:
        "Member `{{member}}` of the exported type `{{declared}}` hides `unknown`, and every module that reads it has to guess. Give it the type it holds, or parse it where it arrives and keep the type local.",
      unknownLeak:
        "Member `{{member}}` hides `unknown`, and `{{via}}` hands this module-local type to other modules, which have to guess. Give it the type it holds, or keep the value inside this module.",
      unknownDefault:
        "Type parameter `{{parameter}}` of the exported type `{{declared}}` defaults to `unknown`, so every bare use of `{{declared}}` hides it. Default it to the type it holds, or write the argument at each use.",
    },
  },
  createOnce(context) {
    let environment: TypeAliasEnvironment | null = null;
    let locals = new Map<string, readonly DeclaredType[]>();
    const reached = new Set<DeclaredType>();

    const hidesUnknown = (type: ESTree.TSType): boolean =>
      environment !== null && resolvesToUnknown(type, environment);

    const reportMember = (node: ESTree.Node, member: string, declared: string): void =>
      context.report({ node, messageId: "unknownMember", data: { member, declared } });

    const checkMembers = (declared: DeclaredType, members: readonly ESTree.TSSignature[]): void => {
      for (const { key, name, type } of typedMembers(members)) {
        if (hidesUnknown(type)) reportMember(key, name ?? "[computed]", declared.id.name);
        else if (type.type === "TSTypeLiteral") checkMembers(declared, type.members);
      }
    };

    const leakedThrough = (via: string): Outward => {
      const outward: Outward = {
        property: (member) => {
          const name = memberName(member);
          const type = member.typeAnnotation?.typeAnnotation;
          if (name === "cause" || type === undefined || !hidesUnknown(type)) return true;
          context.report({
            node: member.key,
            messageId: "unknownLeak",
            data: { member: name ?? "[computed]", via },
          });
          return false;
        },
        reference: (reference) => {
          const name = typeReferenceName(reference);
          const declared = name === null ? undefined : locals.get(name);
          if (name === null || declared === undefined) return;
          if (lexicalTypeParameterNames(reference, context.sourceCode.visitorKeys).has(name)) return;
          for (const local of declared) {
            if (reached.has(local)) continue;
            reached.add(local);
            walkDeclared(local, outward);
          }
        },
      };
      return outward;
    };

    const exportedOutward = (via: string): Outward => ({
      property: () => true,
      reference: leakedThrough(via).reference,
    });

    const checkExported = (declared: DeclaredType): void => {
      if (!isExported(declared)) return;
      for (const parameter of declared.typeParameters?.params ?? []) {
        if (parameter.default !== null && hidesUnknown(parameter.default)) {
          context.report({
            node: parameter,
            messageId: "unknownDefault",
            data: { parameter: parameter.name.name, declared: declared.id.name },
          });
        }
      }
      checkMembers(declared, ownMembers(declared));
      walkDeclared(declared, exportedOutward(declared.id.name));
    };

    const checkFunction = (node: ESTree.Function | ESTree.ArrowFunctionExpression, via: string): void => {
      const returned = node.returnType?.typeAnnotation;
      if (returned !== undefined) walkOutward(returned, exportedOutward(via));
    };

    return {
      Program(node) {
        environment = createTypeAliasEnvironment(node, context.sourceCode.visitorKeys);
        locals = moduleLocalTypes(node);
        reached.clear();
      },
      TSInterfaceDeclaration: checkExported,
      TSTypeAliasDeclaration(node) {
        if (hidesUnknown(node.typeAnnotation)) {
          context.report({ node: node.id, messageId: "unknownAlias", data: { alias: node.id.name } });
        }
        checkExported(node);
      },
      ClassDeclaration(node) {
        if (node.id === null || !isExported(node)) return;
        const via = node.id.name;
        for (const el of node.body.body) {
          if (el.type === "MethodDefinition" && isPublic(el)) checkFunction(el.value, via);
        }
        for (const { key, name, type } of publicFields(node.body)) {
          if (hidesUnknown(type)) reportMember(key, name, via);
          else walkOutward(type, exportedOutward(via));
        }
      },
      FunctionDeclaration(node) {
        if (isExported(node)) checkFunction(node, node.id?.name ?? "default");
      },
      VariableDeclarator(node) {
        if (
          node.parent.type !== "VariableDeclaration" ||
          !isExported(node.parent) ||
          node.id.type !== "Identifier"
        ) {
          return;
        }
        const via = node.id.name;
        const annotated = node.id.typeAnnotation?.typeAnnotation;
        if (annotated !== undefined) walkOutward(annotated, exportedOutward(via));
        if (node.init?.type === "ArrowFunctionExpression" || node.init?.type === "FunctionExpression") {
          checkFunction(node.init, via);
        }
      },
    };
  },
});
