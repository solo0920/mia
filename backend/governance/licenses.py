"""Concrete license-id rules and obligation derivation.

License facts (what a license allows) are separate from project approvals
(what MIA decided to allow). Gate logic cross-checks both.
"""

from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True)
class LicenseRule:
    license_id: str
    name: str
    url: str
    commercial_use: str  # allowed | prohibited | requires_review
    redistribution: str  # allowed | share_alike | prohibited | requires_review
    remote_transfer: str  # allowed | prohibited | requires_review
    attribution: bool = False
    share_alike: bool = False
    non_commercial: bool = False

    def obligation_texts(self) -> list[str]:
        obligations: list[str] = []
        if self.attribution:
            obligations.append(f"attribution: 需標示 {self.name}（{self.license_id}）來源與作者")
        if self.share_alike:
            obligations.append(f"share_alike: {self.name}（{self.license_id}）衍生資料需以相同方式分享")
        if self.non_commercial:
            obligations.append(f"non_commercial: {self.name}（{self.license_id}）僅限非商業用途")
        return obligations


LICENSE_RULES: dict[str, LicenseRule] = {
    "CC0-1.0": LicenseRule(
        license_id="CC0-1.0",
        name="Creative Commons CC0 1.0",
        url="https://creativecommons.org/publicdomain/zero/1.0/",
        commercial_use="allowed",
        redistribution="allowed",
        remote_transfer="allowed",
    ),
    "PDDL-1.0": LicenseRule(
        license_id="PDDL-1.0",
        name="Open Data Commons Public Domain Dedication and License 1.0",
        url="https://opendatacommons.org/licenses/pddl/1-0/",
        commercial_use="allowed",
        redistribution="allowed",
        remote_transfer="allowed",
    ),
    "CC-BY-3.0": LicenseRule(
        license_id="CC-BY-3.0",
        name="Creative Commons Attribution 3.0",
        url="https://creativecommons.org/licenses/by/3.0/",
        commercial_use="allowed",
        redistribution="allowed",
        remote_transfer="allowed",
        attribution=True,
    ),
    "CC-BY-4.0": LicenseRule(
        license_id="CC-BY-4.0",
        name="Creative Commons Attribution 4.0",
        url="https://creativecommons.org/licenses/by/4.0/",
        commercial_use="allowed",
        redistribution="allowed",
        remote_transfer="allowed",
        attribution=True,
    ),
    "ODC-By-1.0": LicenseRule(
        license_id="ODC-By-1.0",
        name="Open Data Commons Attribution License 1.0",
        url="https://opendatacommons.org/licenses/by/1-0/",
        commercial_use="allowed",
        redistribution="allowed",
        remote_transfer="allowed",
        attribution=True,
    ),
    "CC-BY-SA-4.0": LicenseRule(
        license_id="CC-BY-SA-4.0",
        name="Creative Commons Attribution-ShareAlike 4.0",
        url="https://creativecommons.org/licenses/by-sa/4.0/",
        commercial_use="allowed",
        redistribution="share_alike",
        remote_transfer="allowed",
        attribution=True,
        share_alike=True,
    ),
    "CC-BY-NC-4.0": LicenseRule(
        license_id="CC-BY-NC-4.0",
        name="Creative Commons Attribution-NonCommercial 4.0",
        url="https://creativecommons.org/licenses/by-nc/4.0/",
        commercial_use="prohibited",
        redistribution="allowed",
        remote_transfer="requires_review",
        attribution=True,
        non_commercial=True,
    ),
    "CC-BY-NC-SA-4.0": LicenseRule(
        license_id="CC-BY-NC-SA-4.0",
        name="Creative Commons Attribution-NonCommercial-ShareAlike 4.0",
        url="https://creativecommons.org/licenses/by-nc-sa/4.0/",
        commercial_use="prohibited",
        redistribution="share_alike",
        remote_transfer="requires_review",
        attribution=True,
        share_alike=True,
        non_commercial=True,
    ),
    "GPL-3.0": LicenseRule(
        license_id="GPL-3.0",
        name="GNU General Public License v3.0",
        url="https://www.gnu.org/licenses/gpl-3.0.html",
        commercial_use="allowed",
        redistribution="share_alike",
        remote_transfer="requires_review",
        share_alike=True,
    ),
    "ALL-RIGHTS-RESERVED": LicenseRule(
        license_id="ALL-RIGHTS-RESERVED",
        name="All Rights Reserved (synthetic policy test fixture)",
        url="https://example.invalid/all-rights-reserved",
        commercial_use="prohibited",
        redistribution="prohibited",
        remote_transfer="prohibited",
    ),
}


def get_license_rule(license_id: str) -> LicenseRule | None:
    return LICENSE_RULES.get(license_id)


def evaluate_licenses(
    license_ids: list[str],
    action: str,
    *,
    commercial: bool = False,
) -> tuple[list[str], list[str]]:
    """Return (reason_codes, obligations) for all concrete license ids."""
    issues: list[str] = []
    obligations: list[str] = []
    seen_obligations: set[str] = set()
    for license_id in sorted(set(license_ids)):
        rule = get_license_rule(license_id)
        if rule is None:
            issues.append(f"UNKNOWN_LICENSE:{license_id}")
            continue
        if commercial and rule.commercial_use != "allowed":
            issues.append(f"COMMERCIAL_USE_NOT_ALLOWED:{license_id}")
        if action == "redistribution":
            if rule.redistribution == "prohibited":
                issues.append(f"REDISTRIBUTION_NOT_ALLOWED:{license_id}")
            elif rule.redistribution == "requires_review":
                issues.append(f"REDISTRIBUTION_REQUIRES_REVIEW:{license_id}")
        if action == "remote_transfer" and rule.remote_transfer != "allowed":
            issues.append(f"REMOTE_TRANSFER_NOT_ALLOWED:{license_id}")
        for text in rule.obligation_texts():
            if text not in seen_obligations:
                seen_obligations.add(text)
                obligations.append(text)
    return issues, obligations
