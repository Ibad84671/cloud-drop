"""Syntax-check the CloudFormation templates.

PyYAML does not natively understand CloudFormation intrinsic tags
(!Ref, !Sub, !GetAtt, ...), so unknown tags are treated as opaque strings.
This validates pure YAML structure; run `cfn-lint` for semantic checks.
"""

import yaml


class CloudFormationLoader(yaml.SafeLoader):
    pass


def unknown_constructor(loader, tag_suffix, node):
    if isinstance(node, yaml.ScalarNode):
        return f'{tag_suffix} {loader.construct_scalar(node)}'
    if isinstance(node, yaml.SequenceNode):
        return [unknown_constructor(loader, tag_suffix, child) for child in node.value]
    if isinstance(node, yaml.MappingNode):
        return {k.value: unknown_constructor(loader, tag_suffix, v) for k, v in node.value}
    raise ValueError(node)


CloudFormationLoader.add_multi_constructor('!', unknown_constructor)

for name in ['infrastructure/cfn/main.yaml', 'infrastructure/cfn/waf.yaml']:
    doc = yaml.load(open(name, encoding='utf-8'), Loader=CloudFormationLoader)
    print(f'{name}: OK - {len(doc.get("Resources", {}))} resources')

main = yaml.load(open('infrastructure/cfn/main.yaml', encoding='utf-8'), Loader=CloudFormationLoader)
res = main['Resources']
print('Outputs:', len(main['Outputs']))
print('Lambda functions:', sum(1 for r in res.values() if r['Type'] == 'AWS::Lambda::Function'))
print('IAM roles:', sum(1 for r in res.values() if r['Type'] == 'AWS::IAM::Role'))
print('API methods:', sum(1 for r in res.values() if r['Type'] == 'AWS::ApiGateway::Method'))
print('YAML VALIDATION PASSED')
