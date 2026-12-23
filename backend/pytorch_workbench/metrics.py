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


def _roc_auc_binary(truth: np.ndarray, scores: np.ndarray) -> float | None:
    positives = int(np.sum(truth == 1))
    negatives = int(np.sum(truth == 0))
    if positives == 0 or negatives == 0:
        return None
    order = np.argsort(scores, kind="mergesort")
    sorted_scores = scores[order]
    ranks = np.empty(len(scores), dtype=np.float64)
    index = 0
    while index < len(sorted_scores):
        end = index + 1
        while end < len(sorted_scores) and sorted_scores[end] == sorted_scores[index]:
            end += 1
        average_rank = (index + 1 + end) / 2.0
        ranks[order[index:end]] = average_rank
        index = end
    positive_rank_sum = float(np.sum(ranks[truth == 1]))
    return (positive_rank_sum - positives * (positives + 1) / 2.0) / float(positives * negatives)


def _average_precision_binary(truth: np.ndarray, scores: np.ndarray) -> float | None:
    positives = int(np.sum(truth == 1))
    if positives == 0:
        return None
    order = np.argsort(-scores, kind="mergesort")
    sorted_truth = truth[order]
    tp = 0
    fp = 0
    previous_recall = 0.0
    average_precision = 0.0
    index = 0
    while index < len(sorted_truth):
        end = index + 1
        while end < len(sorted_truth) and scores[order[end]] == scores[order[index]]:
            end += 1
        group_tp = int(np.sum(sorted_truth[index:end] == 1))
        group_fp = (end - index) - group_tp
        tp += group_tp
        fp += group_fp
        recall = tp / positives
        precision = tp / (tp + fp) if (tp + fp) > 0 else 0.0
        average_precision += (recall - previous_recall) * precision
        previous_recall = recall
        index = end
    return average_precision


def _expected_calibration_error(
    truth: np.ndarray, probabilities: np.ndarray, *, bins: int = 10
) -> float | None:
    if len(truth) == 0:
        return None
    confidence = np.max(probabilities, axis=1)
    predicted = np.argmax(probabilities, axis=1)
    correct = (predicted == truth).astype(np.float64)
    ece = 0.0
    total = float(len(truth))
    for bin_index in range(bins):
        lower = bin_index / bins
        upper = (bin_index + 1) / bins
        if bin_index == bins - 1:
            mask = (confidence >= lower) & (confidence <= upper)
        else:
            mask = (confidence >= lower) & (confidence < upper)
        count = int(np.sum(mask))
        if count == 0:
            continue
        ece += (count / total) * abs(float(np.mean(confidence[mask])) - float(np.mean(correct[mask])))
    return float(ece)


def _roc_curve_binary(truth: np.ndarray, scores: np.ndarray, *, max_points: int = 21) -> list[dict[str, float]]:
    positives = int(np.sum(truth == 1))
    negatives = int(np.sum(truth == 0))
    if positives == 0 or negatives == 0:
        return []
    order = np.argsort(-scores, kind="mergesort")
    sorted_truth = truth[order]
    sorted_scores = scores[order]
    points: list[dict[str, float]] = [{"fpr": 0.0, "tpr": 0.0, "threshold": 1.0}]
    tp = 0
    fp = 0
    index = 0
    while index < len(sorted_scores):
        end = index + 1
        while end < len(sorted_scores) and sorted_scores[end] == sorted_scores[index]:
            end += 1
        tp += int(np.sum(sorted_truth[index:end] == 1))
        fp += (end - index) - int(np.sum(sorted_truth[index:end] == 1))
        points.append(
            {
                "fpr": round(fp / float(negatives), 6),
                "tpr": round(tp / float(positives), 6),
                "threshold": round(float(sorted_scores[index]), 6),
            }
        )
        index = end
    if len(points) <= max_points:
        return points
    selected = {0, len(points) - 1}
    step = (len(points) - 1) / float(max_points - 1)
    for i in range(max_points):
        selected.add(int(round(i * step)))
    return [points[i] for i in sorted(selected)]


def _calibration_bins(
    truth: np.ndarray,
    probabilities: np.ndarray,
    *,
    bins: int = 10,
) -> dict[str, Any]:
    confidence = np.max(probabilities, axis=1)
    predicted = np.argmax(probabilities, axis=1)
    correct = (predicted == truth).astype(np.float64)
    rows: list[dict[str, Any]] = []
    ece = 0.0
    total = float(len(truth))
    for bin_index in range(bins):
        lower = bin_index / bins
        upper = (bin_index + 1) / bins
        if bin_index == bins - 1:
            mask = (confidence >= lower) & (confidence <= upper)
        else:
            mask = (confidence >= lower) & (confidence < upper)
        count = int(np.sum(mask))
        if count == 0:
            rows.append(
                {
                    "bin": bin_index,
                    "lower": round(lower, 6),
                    "upper": round(upper, 6),
                    "count": 0,
                    "confidence": None,
                    "accuracy": None,
                    "gap": None,
                }
            )
            continue
        bin_confidence = float(np.mean(confidence[mask]))
        bin_accuracy = float(np.mean(correct[mask]))
        gap = abs(bin_confidence - bin_accuracy)
        ece += (count / total) * gap
        rows.append(
            {
                "bin": bin_index,
                "lower": round(lower, 6),
                "upper": round(upper, 6),
                "count": count,
                "confidence": round(bin_confidence, 6),
                "accuracy": round(bin_accuracy, 6),
                "gap": round(gap, 6),
            }
        )
    brier = float(np.mean(np.sum((probabilities - np.eye(probabilities.shape[1])[truth]) ** 2, axis=1)))
    return {
        "binCount": bins,
        "bins": rows,
        "ece": round(float(ece), 6),
        "brierScore": round(brier, 6),
        "sampleCount": int(len(truth)),
    }


def compute_classification_metrics(
    y_true: Sequence[int] | np.ndarray,
    y_pred: Sequence[int] | np.ndarray,
    class_names: Sequence[str],
    probabilities: Sequence[Sequence[float]] | np.ndarray | None = None,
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
    probability_array: np.ndarray | None = None
    if probabilities is not None:
        try:
            probability_array = np.asarray(probabilities, dtype=np.float64)
        except (TypeError, ValueError):
            probability_array = None
        if (
            probability_array is None
            or probability_array.shape != (len(truth), n_classes)
            or not np.all(np.isfinite(probability_array))
            or np.any(probability_array < 0)
            or np.any(probability_array > 1)
            or total > 0
            and not np.allclose(probability_array.sum(axis=1), 1.0, atol=1e-3)
        ):
            probability_array = None
    auroc_values: list[float] = []
    auprc_values: list[float] = []
    if probability_array is not None:
        for class_index in range(n_classes):
            binary_truth = (truth == class_index).astype(np.int64)
            scores = probability_array[:, class_index]
            auroc = _roc_auc_binary(binary_truth, scores)
            auprc = _average_precision_binary(binary_truth, scores)
            if auroc is not None:
                auroc_values.append(auroc)
            if auprc is not None:
                auprc_values.append(auprc)
    ece = _expected_calibration_error(truth, probability_array) if probability_array is not None else None
    brier = (
        float(
            np.mean(
                np.sum(
                    (probability_array - np.eye(n_classes)[truth]) ** 2,
                    axis=1,
                )
            )
        )
        if probability_array is not None and len(truth) > 0
        else None
    )
    calibration = (
        _calibration_bins(truth, probability_array)
        if probability_array is not None and len(truth) > 0
        else None
    )
    roc_classes: list[dict[str, Any]] = []
    if probability_array is not None and len(truth) > 0:
        for class_index, label in enumerate(class_names):
            binary_truth = (truth == class_index).astype(np.int64)
            points = _roc_curve_binary(binary_truth, probability_array[:, class_index])
            roc_classes.append(
                {
                    "label": str(label),
                    "auc": round(float(_roc_auc_binary(binary_truth, probability_array[:, class_index]) or 0.0), 6)
                    if len(set(binary_truth.tolist())) == 2
                    else None,
                    "points": points,
                }
            )
    log_loss: float | None = None
    if probability_array is not None and len(truth) > 0:
        selected = probability_array[np.arange(len(truth)), truth]
        clipped = np.clip(selected, 1e-15, 1.0)
        log_loss = float(-np.mean(np.log(clipped)))
    row_sums = matrix.sum(axis=1, keepdims=True).astype(np.float64)
    normalized = np.divide(
        matrix.astype(np.float64),
        np.where(row_sums == 0, 1.0, row_sums),
    )
    return {
        "accuracy": round(accuracy, 6),
        "balancedAccuracy": round(balanced_accuracy, 6),
        "macroF1": round(macro_f1, 6),
        "cohenKappa": round(float(kappa), 6),
        "logLoss": round(float(log_loss), 6) if log_loss is not None else None,
        "aurocMacro": round(float(np.mean(auroc_values)), 6) if auroc_values else None,
        "auprcMacro": round(float(np.mean(auprc_values)), 6) if auprc_values else None,
        "ece": round(float(ece), 6) if ece is not None else None,
        "brierScore": round(brier, 6) if brier is not None else None,
        "confusionMatrix": {
            "labels": [str(label) for label in class_names],
            "matrix": matrix.astype(int).tolist(),
        },
        "confusionMatrixNormalized": {
            "labels": [str(label) for label in class_names],
            "matrix": np.round(normalized, 6).tolist(),
        },
        "perClass": per_class,
        "calibration": calibration,
        "roc": {"classes": roc_classes} if roc_classes else None,
        "epochCount": total,
    }


def summarize_subject_metrics(per_subject: Sequence[dict[str, Any]]) -> dict[str, Any]:
    """Aggregate per-subject balanced accuracy with worst-tail P10 and std."""
    valid = [
        item for item in per_subject
        if isinstance(item, dict) and isinstance(item.get("balancedAccuracy"), (int, float))
    ]
    if not valid:
        return {
            "subjectCount": 0,
            "mean": None,
            "std": None,
            "p10": None,
            "min": None,
            "max": None,
            "worstSubject": None,
            "worstBalancedAccuracy": None,
        }
    names = [str(item.get("subject")) for item in valid]
    values = np.asarray([float(item["balancedAccuracy"]) for item in valid], dtype=np.float64)
    worst_index = int(np.argmin(values))
    return {
        "subjectCount": len(valid),
        "mean": round(float(np.mean(values)), 6),
        "std": round(float(np.std(values)), 6),
        "p10": round(float(np.percentile(values, 10.0)), 6),
        "min": round(float(np.min(values)), 6),
        "max": round(float(np.max(values)), 6),
        "worstSubject": names[worst_index],
        "worstBalancedAccuracy": round(float(values[worst_index]), 6),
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
