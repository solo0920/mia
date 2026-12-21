"""MIA AI Research Platform Foundation contracts (design-only, no runtime services).

This package contains JSON Schema, pure validators and a paper-exercise
generator. It deliberately does not install or call MLflow, a database server,
a Worker service or an Evaluation service.
"""

from .schema_validator import ContractError, definition_names, get_schema, validate_definition

__all__ = [
    "ContractError",
    "definition_names",
    "get_schema",
    "validate_definition",
]
