import ts from "typescript";

export type RelativeImport = {
  specifier: string;
  typeOnly: boolean;
  dynamic: boolean;
};

const isRelative = (specifier: string) => specifier.startsWith(".");

export const extractRelativeImports = (filePath: string, source: string): RelativeImport[] => {
  const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
  const imports: RelativeImport[] = [];

  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const specifier = node.moduleSpecifier.text;
      if (isRelative(specifier)) {
        const clause = node.importClause;
        const allNamedTypeOnly = Boolean(
          clause
            && !clause.name
            && clause.namedBindings
            && ts.isNamedImports(clause.namedBindings)
            && clause.namedBindings.elements.length > 0
            && clause.namedBindings.elements.every((el) => el.isTypeOnly),
        );
        imports.push({
          specifier,
          typeOnly: Boolean(clause?.isTypeOnly || allNamedTypeOnly),
          dynamic: false,
        });
      }
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      const specifier = node.moduleSpecifier.text;
      if (isRelative(specifier)) {
        const allNamedTypeOnly = Boolean(
          node.exportClause
            && ts.isNamedExports(node.exportClause)
            && node.exportClause.elements.length > 0
            && node.exportClause.elements.every((el) => el.isTypeOnly),
        );
        imports.push({
          specifier,
          typeOnly: Boolean(node.isTypeOnly || allNamedTypeOnly),
          dynamic: false,
        });
      }
    } else if (
      ts.isImportTypeNode(node)
      && ts.isLiteralTypeNode(node.argument)
      && ts.isStringLiteral(node.argument.literal)
    ) {
      const specifier = node.argument.literal.text;
      if (isRelative(specifier)) {
        imports.push({ specifier, typeOnly: true, dynamic: false });
      }
    } else if (
      ts.isCallExpression(node)
      && node.expression.kind === ts.SyntaxKind.ImportKeyword
      && node.arguments.length > 0
      && (ts.isStringLiteral(node.arguments[0]) || ts.isNoSubstitutionTemplateLiteral(node.arguments[0]))
    ) {
      const specifier = node.arguments[0].text;
      if (isRelative(specifier)) {
        imports.push({ specifier, typeOnly: false, dynamic: true });
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return imports;
};

const hasModifier = (node: ts.Node, kind: ts.SyntaxKind): boolean =>
  ts.canHaveModifiers(node) && Boolean(ts.getModifiers(node)?.some((m) => m.kind === kind));

export const extractExports = (filePath: string, source: string): string[] => {
  const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
  const names = new Set<string>();

  for (const stmt of sf.statements) {
    if (ts.isExportDeclaration(stmt)) {
      if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
        for (const el of stmt.exportClause.elements) names.add(el.name.text);
      } else if (stmt.exportClause && ts.isNamespaceExport(stmt.exportClause)) {
        names.add(stmt.exportClause.name.text);
      } else if (stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
        names.add(`* from ${stmt.moduleSpecifier.text}`);
      }
      continue;
    }
    if (ts.isExportAssignment(stmt)) {
      names.add("default");
      continue;
    }
    if (!hasModifier(stmt, ts.SyntaxKind.ExportKeyword)) continue;
    if (hasModifier(stmt, ts.SyntaxKind.DefaultKeyword)) {
      names.add("default");
      continue;
    }

    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name)) names.add(decl.name.text);
      }
    } else if (
      (ts.isFunctionDeclaration(stmt)
        || ts.isClassDeclaration(stmt)
        || ts.isInterfaceDeclaration(stmt)
        || ts.isTypeAliasDeclaration(stmt)
        || ts.isEnumDeclaration(stmt))
      && stmt.name
    ) {
      names.add(stmt.name.text);
    }
  }

  return [...names];
};
