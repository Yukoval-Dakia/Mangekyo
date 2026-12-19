import ast
import io
import json
import sys
import tokenize
from pathlib import PurePosixPath


def wide_lines(source, limit):
    source = source.replace('\r\n', '\n').replace('\r', '\n')
    lines = source.split('\n')
    lengths = list(map(len, lines))
    for token in tokenize.generate_tokens(io.StringIO(source).readline):
        if tokenize.tok_name[token.type] not in ('COMMENT', 'STRING', 'FSTRING_MIDDLE'):
            continue
        (first, start), (last, end) = token.start, token.end
        for number in range(first, last + 1):
            left = start if number == first else 0
            right = end if number == last else len(lines[number - 1])
            lengths[number - 1] -= right - left
    return [{'line': i, 'codeLength': n} for i, n in enumerate(lengths, 1) if n > limit]


def imports(name, source, files):
    folder = PurePosixPath(name).parent
    for node in ast.walk(ast.parse(source, name)):
        if not isinstance(node, (ast.Import, ast.ImportFrom)):
            continue
        level = getattr(node, 'level', 0)
        roots = [folder.joinpath(*(['..'] * (level - 1)))] if level else [folder, PurePosixPath('.')]
        module = getattr(node, 'module', None)
        prefix = module.split('.') if module else []
        targets = [prefix + item.name.split('.') for item in node.names]
        if prefix:
            targets.append(prefix)
        for target in targets:
            for root in roots:
                file = str(root.joinpath(*target)) + '.py'
                if level or file in files:
                    yield file
                    break


sources = json.load(sys.stdin)
print(json.dumps({
    name: {'hits': wide_lines(source, int(sys.argv[1])), 'imports': list(imports(name, source, sources))}
    for name, source in sources.items()
}))
