"""Classification metrics and rule-based comparison insights for acceptance reports."""

from __future__ import annotations

from typing import Any, Sequence

import numpy as np

COMPARED_CONFIG_FIELDS = (
    "epochs",
    "batchSize",
    "learningRate",
    "f1",
    "d",
    "f2",
    "kernelLength",
    "dropout",
    "maxFilesPerSubject",
    "maxEpochsPerRecording",
)

CONFIG_LABELS = {
    "epochs": "訓練 epochs",
    "batchSize": "batch size",
    "learningRate": "學習率",
    "f1": "F1 濾波器數",
    "d": "深度倍率 D",
    "f2": "F2 特徵圖數",
    "kernelLength": "卷積核長度",
    "dropout": "Dropout",
    "maxFilesPerSubject": "每受試者檔案數",
    "maxEpochsPerRecording": "每檔 epochs 上限",
}


def compute_classification_metrics(
    y_true: Sequence[int] | np.ndarray,
    y_pred: Sequence[int] | np.ndarray,
    class_names: Sequence[str],
) -> dict[str, Any]:
    truth = np.asarray(y_true, dtype=np.int64)
    pred = np.asarray(y_pred, dtype=np.int64)
    if truth.shape != pred.shape or truth.ndim != 1:
        raise ValueError("y_true 與 y_pred 長度不一致")
    n_classes = len(class_names)
    matrix = np.zeros((n_classes, n_classes), dtype=np.int64)
    for actual, guessed in zip(truth.tolist(), pred.tolist()):
        if 0 <= actual < n_classes and 0 <= guessed < n_classes:
            matrix[actual, guessed] += 1
    total = int(matrix.sum())
    accuracy = float(np.trace(matrix) / total) if total > 0 else 0.0
    per_class: list[dict[str, Any]] = []
    recalls: list[float] = []
    f1s: list[float] = []
    for index, label in enumerate(class_names):
        tp = float(matrix[index, index])
        fp = float(matrix[:, index].sum() - matrix[index, index])
        fn = float(matrix[index, :].sum() - matrix[index, index])
        support = int(matrix[index, :].sum())
        precision = tp / (tp + fp) if (tp + fp) > 0 else 0.0
        recall = tp / (tp + fn) if (tp + fn) > 0 else 0.0
        f1 = (2 * precision * recall / (precision + recall)) if (precision + recall) > 0 else 0.0
        recalls.append(recall)
        f1s.append(f1)
        per_class.append(
            {
                "label": str(label),
                "precision": round(precision, 6),
                "recall": round(recall, 6),
                "f1": round(f1, 6),
                "support": support,
            }
        )
    balanced_accuracy = float(np.mean(recalls)) if recalls else 0.0
    macro_f1 = float(np.mean(f1s)) if f1s else 0.0
    row_totals = matrix.sum(axis=1).astype(np.float64)
    col_totals = matrix.sum(axis=0).astype(np.float64)
    expected = float(np.sum(row_totals * col_totals) / (total * total)) if total > 0 else 0.0
    kappa = (accuracy - expected) / (1.0 - expected) if abs(1.0 - expected) > 1e-12 else 0.0
    return {
        "accuracy": round(accuracy, 6),
        "balancedAccuracy": round(balanced_accuracy, 6),
        "macroF1": round(macro_f1, 6),
        "cohenKappa": round(float(kappa), 6),
        "confusionMatrix": {
            "labels": [str(label) for label in class_names],
            "matrix": matrix.astype(int).tolist(),
        },
        "perClass": per_class,
        "epochCount": total,
    }


def _completed(evaluations: Sequence[dict[str, Any]]) -> list[dict[str, Any]]:
    return [item for item in evaluations if item.get("status") == "completed"]


def _fmt(value: Any) -> str:
    if isinstance(value, float):
        return f"{value:.4g}"
    return str(value)


def compare_evaluations(
    evaluations: Sequence[dict[str, Any]],
) -> dict[str, Any]:
    """Build the historical comparison report and evidence-based hints."""
    completed = _completed(evaluations)
    ordered = sorted(completed, key=lambda item: item.get("createdAt") or "", reverse=True)
    ranked = sorted(
        ordered,
        key=lambda item: (
            -float(item.get("balancedAccuracy") or 0.0),
            -float(item.get("macroF1") or 0.0),
            str(item.get("createdAt") or ""),
        ),
    )
    ranking = [
        {
            "rank": index + 1,
            "evaluationId": item["id"],
            "jobId": item["jobId"],
            "modelId": item["modelId"],
            "modelName": item["modelName"],
            "version": item.get("version") or "",
            "dataset": f"{item.get('datasetId')}@{item.get('datasetVersion')}",
            "balancedAccuracy": item.get("balancedAccuracy", 0.0),
            "accuracy": item.get("accuracy", 0.0),
            "macroF1": item.get("macroF1", 0.0),
        }
        for index, item in enumerate(ranked)
    ]
    best = ranked[0] if ranked else None
    insights: list[str] = []
    recommendations: list[str] = []
    if not best:
        insights.append("尚無完成的模型驗收；請先完成後端訓練，再以實際 EEG 資料執行驗收。")
        recommendations.append("先建立至少一筆訓練完成模型，再以相同 test 受試者進行第一次驗收作為基準。")
    else:
        insights.append(
            f"目前最佳模型為 {best['modelName']} {best.get('version') or ''}（驗收 {best['id']}）：balanced accuracy {float(best['balancedAccuracy']):.4f}、macro F1 {float(best['macroF1']):.4f}，資料集 {best.get('datasetId')}@{best.get('datasetVersion')}。"
        )
        if len(ordered) >= 2:
            chronological = sorted(ordered, key=lambda item: item.get("createdAt") or "")
            latest = chronological[-1]
            previous = chronological[-2]
            delta = float(latest.get("balancedAccuracy", 0.0)) - float(previous.get("balancedAccuracy", 0.0))
            sign = "+" if delta >= 0 else ""
            insights.append(
                f"最近一次驗收 {latest['id']}（{latest['modelName']}）較前一次 {previous['id']} 的 balanced accuracy 變化 {sign}{delta:.4f}。"
            )
            changed = [
                field
                for field in COMPARED_CONFIG_FIELDS
                if latest.get("config", {}).get(field) != previous.get("config", {}).get(field)
            ]
            if changed:
                diffs = "、".join(
                    f"{CONFIG_LABELS.get(field, field)} {_fmt(previous.get('config', {}).get(field))} → {_fmt(latest.get('config', {}).get(field))}"
                    for field in changed
                )
                insights.append(f"兩次驗收的設定差異：{diffs}。")

        # Group average effect of each hyperparameter among completed runs.
        effects: list[tuple[float, str]] = []
        for field in COMPARED_CONFIG_FIELDS:
            groups: dict[str, list[float]] = {}
            for item in ordered:
                value = item.get("config", {}).get(field)
                if value is None:
                    continue
                groups.setdefault(_fmt(value), []).append(float(item.get("balancedAccuracy") or 0.0))
            if len(groups) < 2:
                continue
            averages = {key: float(np.mean(values)) for key, values in groups.items()}
            best_key = max(averages, key=lambda key: averages[key])
            worst_key = min(averages, key=lambda key: averages[key])
            spread = averages[best_key] - averages[worst_key]
            if spread >= 0.005:
                effects.append(
                    (
                        spread,
                        f"{CONFIG_LABELS.get(field, field)} = {best_key} 的已完成驗收平均 balanced accuracy 最高（{averages[best_key]:.4f}；最低為 {worst_key} 的 {averages[worst_key]:.4f}，差距 {spread:.4f}）。",
                    )
                )
        for _spread, text in sorted(effects, key=lambda pair: pair[0], reverse=True)[:4]:
            insights.append(text)

        best_score = float(best.get("balancedAccuracy") or 0.0)
        if best_score < 0.6:
            recommendations.append(
                f"最佳 balanced accuracy 為 {best_score:.4f}，仍接近 2 類隨機水準（0.5）；優先增加訓練 epochs／資料覆蓋、確認 T1/T2 標籤與前處理，再調整網路寬度。"
            )
        else:
            recommendations.append(
                f"保留目前最佳設定作為基準（{best['modelName']}，balanced accuracy {best_score:.4f}）；下一次只改一個超參數，並以同一 test 受試者驗收，才能判斷改善來源。"
            )
        if len(ordered) < 3:
            recommendations.append("目前樣本數少，單次驗收差異可能來自受試者變異；建議累積至少 3 次同資料集驗收再比較設定趨勢。")
        recommendations.append(
            "驗收看板僅供研究與模型選型參考；請勿作為臨床診斷、情緒辨識或未經治理的宣稱，且不得用 test 結果回頭調參後仍宣稱獨立驗收。"
        )

    return {
        "generatedAt": _now(),
        "totalEvaluations": len(ordered),
        "bestEvaluationId": best["id"] if best else None,
        "bestModelName": best["modelName"] if best else None,
        "bestMetric": "balancedAccuracy",
        "bestValue": float(best["balancedAccuracy"]) if best else None,
        "evaluations": ordered,
        "ranking": ranking,
        "insights": insights,
        "recommendations": recommendations,
    }


def _now() -> str:
    from datetime import datetime, timezone

    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def evaluation_insights(
    report: dict[str, Any],
    previous: dict[str, Any] | None,
    best_before: dict[str, Any] | None,
) -> list[str]:
    insights: list[str] = []
    score = float(report.get("balancedAccuracy") or 0.0)
    if previous:
        delta = score - float(previous.get("balancedAccuracy") or 0.0)
        sign = "+" if delta >= 0 else ""
        insights.append(
            f"相較前一次驗收 {previous['id']}（{previous['modelName']}，balanced accuracy {float(previous.get('balancedAccuracy') or 0.0):.4f}），本次變化 {sign}{delta:.4f}。"
        )
        changed = [
            field
            for field in COMPARED_CONFIG_FIELDS
            if report.get("config", {}).get(field) != previous.get("config", {}).get(field)
        ]
        if changed:
            insights.append(
                "與前一次不同的設定："
                + "、".join(
                    f"{CONFIG_LABELS.get(field, field)} {_fmt(previous.get('config', {}).get(field))} → {_fmt(report.get('config', {}).get(field))}"
                    for field in changed
                )
                + "。"
            )
        else:
            insights.append("本次與前一次使用相同超參數；分數差異可能來自模型原始碼修改或受試者取樣。")
    else:
        insights.append("這是此資料集的第一筆驗收，將作為後續模型比較的基準。")
    if best_before:
        best_score = float(best_before.get("balancedAccuracy") or 0.0)
        if score > best_score:
            insights.append(
                f"新最佳結果：balanced accuracy {score:.4f}，超越先前最佳 {best_before['id']} 的 {best_score:.4f}（+{score - best_score:.4f}）。"
            )
        else:
            insights.append(
                f"尚未超越目前最佳 {best_before['id']}（{best_before['modelName']}）的 balanced accuracy {best_score:.4f}。"
            )
    gap = abs(float(report.get("perClass", [{}])[0].get("recall", 0.0)) - float(report.get("perClass", [{}, {}])[1].get("recall", 0.0))) if len(report.get("perClass", [])) >= 2 else 0.0
    if gap >= 0.2:
        insights.append(f"兩類別 recall 差距達 {gap:.4f}，模型可能偏向多數類；可檢查類別平衡、標籤品質或加入 class weight。")
    return insights
