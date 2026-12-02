#!/usr/bin/env python3
"""Mangekyo ML Route 3: Fine-tuned Chinese STEM & Wrong-Problem Embedding (mangekyo-stem-embed-v1).

Trains a Matryoshka contrastive embedding (512d / 256d / 128d) initialized from
BAAI/bge-small-zh-v1.5 on Kaggle GPU (T4/P100) or Apple Silicon M4 MPS, optimizing
three core Mangekyo retrieval & knowledge-graph tasks simultaneously:
  1. Concept Alias & Cross-Notation Deduplication vs Confusable Separation
     (aligned to modules/content/entity-resolver.ts duplicateMinScore = 0.72)
  2. Isomorphic STEM Problem Equivalence vs Surface-Shell Traps
  3. Wrong-Problem Symptom -> Mistake Crystal Retrieval
     (aligned to executors/memory-engine/retrieve.ts)

Enforces strict concept-family-disjoint train/test splits so every held-out benchmark
number measures genuine generalization to unseen concepts, unseen problems, and unseen errors.
"""
from __future__ import annotations

import argparse
import json
import math
import os
import random
import subprocess
import sys
import tarfile
import time
from collections import defaultdict
from pathlib import Path
from typing import Any


def _ensure_deps(dry_run: bool) -> None:
    if dry_run:
        return
    needed = []
    for pkg, mod in [
        ("sentence-transformers>=3.0.0", "sentence_transformers"),
        ("datasets>=2.18.0", "datasets"),
        ("accelerate>=0.30.0", "accelerate"),
    ]:
        try:
            __import__(mod)
        except ImportError:
            needed.append(pkg)
    if needed:
        print(f"[setup] installing {needed} ...", flush=True)
        subprocess.check_call([sys.executable, "-m", "pip", "install", "-q", *needed])


# ---------------------------------------------------------------------------
# Curated Mangekyo STEM Concept Families (Math, Physics, Chem, Bio, CS, Eng, Pol/Hist)
# Each family contains:
#   concept: canonical name
#   aliases: cross-notation / LaTeX / bilingual / intuitive paraphrases (POSITIVES)
#   confusable: confusable neighbor concept & description (HARD NEGATIVES: must stay < 0.65)
#   iso_a, iso_b: two isomorphic problems with different surface shells (POSITIVES)
#   trap_shell: surface-similar problem requiring a DIFFERENT concept (HARD NEGATIVE)
#   symptom: realistic learner mistake / wrong step
#   crystal: canonical mistakeCrystal rule diagnosing that bug (POSITIVE)
#   wrong_crystal: same-chapter different mistakeCrystal rule (HARD NEGATIVE)
# ---------------------------------------------------------------------------
STEM_FAMILIES: list[dict[str, Any]] = [
    # --- Mathematics: Calculus & Functions ---
    {
        "id": "math_equiv_infinitesimal", "subject": "math",
        "concept": "等价无穷小替换",
        "aliases": ["x->0 时 sin x ~ x, tan x ~ x, e^x - 1 ~ x 的乘除因子等价代换", "equivalent infinitesimals substitution in limit products"],
        "confusable": "洛必达法则 L'Hopital rule：0/0 或 ∞/∞ 未定式对分子分母分别求导",
        "iso_a": "求极限 lim(x->0) (sin 3x · ln(1+2x)) / (x · (e^x - 1))",
        "iso_b": "计算当 t 趋近于 0 时 (tan 5t · (1 - cos 2t)) / t^3 的值",
        "trap_shell": "求极限 lim(x->0) (tan x - sin x) / x^3，若在加减项直接用 sin x ~ x 会得到 0",
        "symptom": "计算 lim(x->0) (tan x - sin x)/x^3 时把 tan x 和 sin x 直接都换成 x 算出 0",
        "crystal": "等价无穷小替换仅适用于乘除因子；加减项中相消会导致低阶项丢失，必须改用泰勒展开或提取公因式",
        "wrong_crystal": "使用洛必达法则前必须先确认满足 0/0 或 ∞/∞ 未定式且导数极限存在",
    },
    {
        "id": "math_lhopital", "subject": "math",
        "concept": "洛必达法则",
        "aliases": ["L'Hopital's Rule 未定式分子分母分别求导求极限", "0/0 型与 ∞/∞ 型导数比值极限法"],
        "confusable": "商的求导法则 (u/v)' = (u'v - uv')/v^2",
        "iso_a": "利用分子分母分别求导计算 lim(x->+∞) (ln x) / x^0.5",
        "iso_b": "求 0/0 未定式 lim(x->1) (x^3 - 3x + 2) / (x - 1)^2 的极限",
        "trap_shell": "求函数 f(x) = (ln x) / x^2 的一阶导数 f'(x)",
        "symptom": "求 lim(x->0) (x + cos x)/x 时未检验分子趋于 1 而不是 0 就直接分子分母求导",
        "crystal": "洛必达法则仅对 0/0 或 ∞/∞ 型未定式成立，非未定式直接求导会得出完全错误的极限",
        "wrong_crystal": "函数商求导必须套用 (u'v - uv')/v^2，不能写成 u'/v'",
    },
    {
        "id": "math_chain_rule", "subject": "math",
        "concept": "复合函数链式求导法则",
        "aliases": ["Chain Rule dy/dx = (dy/du)(du/dx)", "由外向内逐层求导再相乘 [f(g(x))]' = f'(g(x))g'(x)"],
        "confusable": "乘积求导法则 Product Rule (fg)' = f'g + fg'",
        "iso_a": "求函数 y = sin(3x^2 + 1) 关于 x 的导数",
        "iso_b": "计算 f(t) = e^(cos(2t)) 的一阶导数 f'(t)",
        "trap_shell": "求函数 y = x^2 · sin(x) 关于 x 的导数",
        "symptom": "求 (e^(2x))' 时直接写成 e^(2x)，漏乘了内层函数 2x 的导数 2",
        "crystal": "复合函数求导必须把每一层内函数的导数连乘到底，不能只对外层求导后忘记乘 g'(x)",
        "wrong_crystal": "两个函数相乘求导要展开为前导后不导加前不导后导，不能直接导数相乘",
    },
    {
        "id": "math_integration_by_parts", "subject": "math",
        "concept": "分部积分法",
        "aliases": ["Integration by Parts ∫u dv = uv - ∫v du", "反对幂指三选 u 的乘积型积分拆分法"],
        "confusable": "换元积分法 u-substitution：令 u = g(x), du = g'(x)dx",
        "iso_a": "计算不定积分 ∫ x · e^x dx",
        "iso_b": "求定积分 ∫_0^1 x · cos(2x) dx 的精确值",
        "trap_shell": "计算不定积分 ∫ 2x · e^(x^2) dx",
        "symptom": "算 ∫ x·ln x dx 时把 u 选成 x、dv 选成 ln x dx 导致积分越积越复杂",
        "crystal": "分部积分按“反、对、幂、指、三”优先级选 u，把对数函数留在 u 位置求导消去对数",
        "wrong_crystal": "定积分换元时必须同步变换积分上下限，不能沿用旧变量的区间端点",
    },
    {
        "id": "math_quadratic_discriminant", "subject": "math",
        "concept": "一元二次方程根的判别式",
        "aliases": ["Δ = b^2 - 4ac 判别实根个数", "Quadratic discriminant condition for real roots"],
        "confusable": "韦达定理 Vieta's formulas：x1 + x2 = -b/a, x1·x2 = c/a",
        "iso_a": "已知方程 k x^2 + 4x + 1 = 0 有两个不相等实数根，求 k 的取值范围",
        "iso_b": "抛物线 y = m x^2 - 2x + 3 与 x 轴无交点时，确定参数 m 的范围",
        "trap_shell": "已知方程 x^2 - 5x + 6 = 0 的两根为 α, β，求 α^2 + β^2 的值",
        "symptom": "含参二次方程 kx^2 + 4x + 1 = 0 有两不等实根只列 Δ > 0，漏掉二次项系数 k ≠ 0",
        "crystal": "使用判别式 Δ = b^2 - 4ac 讨论二次方程实根时，必须同步限定二次项系数 a ≠ 0",
        "wrong_crystal": "套用韦达定理求两根之和与积前，需先验证 Δ ≥ 0 确保实根存在",
    },
    {
        "id": "math_vieta", "subject": "math",
        "concept": "韦达定理",
        "aliases": ["根与系数的关系 x1+x2=-b/a, x1x2=c/a", "Vieta's formulas symmetric root sums"],
        "confusable": "一元二次方程求根公式 x = (-b ± √(b^2-4ac)) / (2a)",
        "iso_a": "设 x1, x2 是 x^2 - 3x - 5 = 0 的两根，求 1/x1 + 1/x2",
        "iso_b": "若直线 y = x + 1 与椭圆交于 A, B 两点，联立后用根与系数关系求弦长 |AB|",
        "trap_shell": "直接解方程 2x^2 - 7x + 3 = 0 求出两个具体根",
        "symptom": "套用 x1 + x2 = b/a 忘记负号，导致联立椭圆弦长中点坐标符号全反",
        "crystal": "韦达定理中两根之和带负号 x1 + x2 = -b/a，两根之积为正 c/a，且需先检查 Δ ≥ 0",
        "wrong_crystal": "配方法配方时方程两边必须同时加上一次项系数一半的平方",
    },
    {
        "id": "math_inequality_sign", "subject": "math",
        "concept": "不等式同乘负数变号",
        "aliases": ["不等式两边乘或除以负数必须反转不等号方向", "reversing inequality direction when multiplying by negative number"],
        "confusable": "均值不等式 AM-GM：(a+b)/2 ≥ √(ab) 一正二定三相等",
        "iso_a": "解一元一次不等式 -3x + 5 > 14",
        "iso_b": "已知 a < 0，解关于 x 的含参不等式 a x - 2a ≤ 0",
        "trap_shell": "已知 x > 0，求 x + 4/x 的最小值",
        "symptom": "解分式不等式 (x-1)/(x+2) < 1 时直接两边同乘 (x+2) 未讨论正负号",
        "crystal": "不等式去分母或同乘含参表达式时严禁直接相乘，必须移项通分或按正负分类讨论并反转不等号",
        "wrong_crystal": "使用基本不等式求最值必须验证一正、二定、三相等三个条件同时成立",
    },
    {
        "id": "math_am_gm", "subject": "math",
        "concept": "基本不等式与均值不等式",
        "aliases": ["AM-GM inequality a+b >= 2√(ab)", "一正二定三相等求最值"],
        "confusable": "柯西不等式 Cauchy-Schwarz：(a^2+b^2)(c^2+d^2) ≥ (ac+bd)^2",
        "iso_a": "已知 x > 1，求 x + 9/(x - 1) 的最小值",
        "iso_b": "正数 a, b 满足 a + 2b = 1，用配凑常数 1 法求 1/a + 2/b 的最小值",
        "trap_shell": "已知 x^2 + y^2 = 5，求 2x + y 的最大值",
        "symptom": "求 sin x + 4/sin x (0 < x < π/2) 最小值时直接写 2√4 = 4，忽略了 sin x = 2 无解",
        "crystal": "基本不等式取等条件 a = b 必须在定义域内真实可达；取不到等号时要改用对勾函数单调性求端点最值",
        "wrong_crystal": "柯西不等式取等条件是对应分量成比例 a/c = b/d，而非各项相等",
    },
    {
        "id": "math_trig_phase", "subject": "math",
        "concept": "三角函数图像平移与伸缩",
        "aliases": ["y = A sin(ωx + φ) 左加右减只作用于 x 本身", "phase shift of sinusoid y = A sin(ω(x + φ/ω))"],
        "confusable": "三角函数诱导公式：奇变偶不变，符号看象限",
        "iso_a": "把 y = sin(2x) 的图像向右平移 π/6 个单位，写出新解析式",
        "iso_b": "由 y = cos(3x + π/4) 经横坐标平移得到 y = cos(3x) 需要平移多少单位",
        "trap_shell": "化简 sin(π/2 + α) + cos(π - α)",
        "symptom": "把 y = sin(2x) 向右平移 π/6 错写成 y = sin(2x - π/6)，漏提系数 2",
        "crystal": "三角函数左右平移只作用在自变量 x 上：先提出 ω 写成 ω(x - h)，故 sin(2x) 右移 π/6 得 sin(2(x - π/6)) = sin(2x - π/3)",
        "wrong_crystal": "诱导公式判断符号时始终把 α 看作锐角来定位所在象限",
    },
    {
        "id": "math_seq_an_sn", "subject": "math",
        "concept": "数列通项与前 n 项和的关系",
        "aliases": ["a_n = S_n - S_{n-1} (n >= 2) 且需单独验证 n = 1", "recovering sequence general term from partial sum S_n"],
        "confusable": "等差数列前 n 项和公式 S_n = n(a_1 + a_n)/2",
        "iso_a": "已知数列前 n 项和 S_n = n^2 + 2n + 3，求通项公式 a_n",
        "iso_b": "若数列满足 S_n = 2·3^n - 1，判断它是否为等比数列并写出 a_n",
        "trap_shell": "已知等差数列首项 a_1 = 3，公差 d = 2，求前 10 项和 S_10",
        "symptom": "由 S_n = n^2 + 1 算出 S_n - S_{n-1} = 2n - 1 后直接宣称对所有 n ≥ 1 成立，漏查 a_1 = S_1 = 2",
        "crystal": "由 S_n - S_{n-1} 推导通项仅对 n ≥ 2 有效，必须单独计算 a_1 = S_1 并检验能否并入统一公式，否则写分段形式",
        "wrong_crystal": "等比数列求和公式分 q = 1 和 q ≠ 1 两种情况，未知公比是否为 1 时必须分类讨论",
    },
    {
        "id": "math_geom_sum_q1", "subject": "math",
        "concept": "等比数列求和公比分类讨论",
        "aliases": ["geometric series sum case split q = 1 vs q != 1", "等比数列前 n 项和需检验公比 q 是否等于 1"],
        "confusable": "错位相减法：等差乘等比数列求和",
        "iso_a": "求数列 1, a, a^2, ..., a^(n-1) 的前 n 项和",
        "iso_b": "已知公比为 x 的等比数列首项为 2，写出前 n 项和表达式",
        "trap_shell": "求数列 a_n = n · 2^n 的前 n 项和",
        "symptom": "求 1 + a + a^2 + ... + a^(n-1) 直接写成 (1 - a^n)/(1 - a) 忘记讨论 a = 1",
        "crystal": "含参等比数列求和必须先分 q = 1（和为 n·a_1）与 q ≠ 1（和为 a_1(1-q^n)/(1-q)）两类讨论，防止分母为零",
        "wrong_crystal": "错位相减法最后一项要带负号且项数对齐需仔细核对指数范围",
    },
    {
        "id": "math_bayes", "subject": "math",
        "concept": "贝叶斯公式与条件概率",
        "aliases": ["Bayes' Theorem P(A|B) = P(B|A)P(A) / P(B)", "由结果反推原因的后验概率计算"],
        "confusable": "相互独立事件乘法公式 P(A∩B) = P(A)P(B)",
        "iso_a": "某病患病率 1%，检测灵敏度 99%、假阳性率 5%，检测呈阳性时真正患病的概率是多少",
        "iso_b": "甲乙两箱次品率分别为 2% 和 5%，任选一箱抽出一件次品，求它来自乙箱的概率",
        "trap_shell": "连续抛掷两枚均匀硬币，求两次都出现正面的概率",
        "symptom": "把 P(患病|阳性) 直接当成 P(阳性|患病) = 99%，忽略了低先验患病率与全概率分母",
        "crystal": "计算后验条件概率切忌混淆 P(A|B) 与 P(B|A)，必须用全概率公式展开分母 P(B) = P(B|A)P(A) + P(B|¬A)P(¬A)",
        "wrong_crystal": "互斥事件满足 P(A∪B)=P(A)+P(B)，但独立事件不能直接相加而应减去交集",
    },
    {
        "id": "math_eigenvector", "subject": "math",
        "concept": "矩阵特征值与特征向量",
        "aliases": ["Eigenvalue and Eigenvector Av = λv, det(A - λI) = 0", "线性变换下方向不变只伸缩的非零向量"],
        "confusable": "矩阵奇异值分解 SVD：A = U Σ V^T",
        "iso_a": "求二阶矩阵 [[4, 1], [2, 3]] 的全部特征值与对应特征向量",
        "iso_b": "已知矩阵 A 满足 A^2 - 3A + 2I = 0，确定 A 的可能特征值集合",
        "trap_shell": "对 3×2 长方矩阵做奇异值分解并求其最大奇异值",
        "symptom": "求特征向量时把零向量也算作特征向量，或者解 (A - λI)x = 0 忘了要求非零解",
        "crystal": "特征向量按定义必须是非零向量，求特征值需解特征方程 det(A - λI) = 0 再求齐次线性方程组的基础解系",
        "wrong_crystal": "只有方阵才有特征值，奇异值分解适用于任意 m×n 矩阵",
    },
    {
        "id": "math_vector_dot_cross", "subject": "math",
        "concept": "向量点积与夹角垂直判定",
        "aliases": ["Dot product a·b = |a||b|cosθ, a⊥b <=> a·b = 0", "数量积判垂直与投影长度计算"],
        "confusable": "向量叉积 Cross product a×b：结果是垂直于两向量的向量，模长为平行四边形面积",
        "iso_a": "已知向量 a = (2, k), b = (3, -6) 互相垂直，求实数 k",
        "iso_b": "求空间向量 u = (1, 2, -1) 在 v = (2, 0, 1) 方向上的投影",
        "trap_shell": "求同时垂直于空间向量 (1, 0, 2) 和 (0, 1, -1) 的法向量",
        "symptom": "判定两向量夹角为锐角只列 a·b > 0，漏掉排除同向共线（夹角为 0）的情况",
        "crystal": "向量点积 a·b > 0 包含夹角为 0° 的同向共线情形，求锐角范围必须额外剔除两向量同向共线的参数值",
        "wrong_crystal": "三维叉积满足反交换律 a×b = -(b×a)，交换顺序会反转法向量方向",
    },
    {
        "id": "math_conic_definition", "subject": "math",
        "concept": "椭圆第一定义与焦点三角形",
        "aliases": ["Ellipse definition |PF1| + |PF2| = 2a > |F1F2|", "到两定点距离之和为定长的动点轨迹"],
        "confusable": "双曲线第一定义：||PF1| - |PF2|| = 2a < |F1F2|",
        "iso_a": "动点 P 到 F1(-3,0), F2(3,0) 距离之和等于 10，求轨迹方程",
        "iso_b": "椭圆 x^2/25 + y^2/16 = 1 上一点 P 满足 PF1 ⊥ PF2，求焦点三角形 PF1F2 面积",
        "trap_shell": "动点 P 到 F1(-5,0), F2(5,0) 距离之差的绝对值等于 6，求轨迹方程",
        "symptom": "写轨迹方程时见到 |PF1| + |PF2| = 6 且 |F1F2| = 6 仍按椭圆求解，忽略轨迹已退化为线段",
        "crystal": "椭圆定义严格要求 2a > 2c；当 2a = 2c 时轨迹是线段 F1F2，2a < 2c 时轨迹不存在",
        "wrong_crystal": "双曲线定义带绝对值表示两支，若无绝对值仅表示靠近某一焦点的单支",
    },
    {
        "id": "math_log_domain", "subject": "math",
        "concept": "对数函数真数定义域限制",
        "aliases": ["Logarithm domain constraint argument > 0, base > 0 and != 1", "对数方程与单调区间必须先求真数大于零"],
        "confusable": "指数函数性质 y = a^x 值域恒正且过定点 (0, 1)",
        "iso_a": "求函数 f(x) = log_2(x^2 - 4x + 3) 的单调递减区间",
        "iso_b": "解对数方程 log_3(x - 1) + log_3(x - 3) = 1",
        "trap_shell": "求函数 y = 2^(x^2 - 4x + 3) 的单调递减区间",
        "symptom": "解 log_3(x-1) + log_3(x-3) = 1 合并成 (x-1)(x-3)=3 解出 x=0 和 x=4，忘记舍去使真数为负的增根 x=0",
        "crystal": "对数运算合并或求复合单调区间前，必须优先限定原式中每一个真数严格大于 0，并在解方程后逐一验根",
        "wrong_crystal": "指数函数复合单调性遵循同增异减，不需要额外要求指数部分大于零",
    },
    # --- Physics ---
    {
        "id": "phys_newton2", "subject": "physics",
        "concept": "牛顿第二定律",
        "aliases": ["F_net = ma，物体加速度与合外力成正比与质量成反比", "Newton's second law instantaneous force-acceleration relation"],
        "confusable": "牛顿第三定律：作用力与反作用力大小相等、方向相反、作用在两个不同物体上",
        "iso_a": "质量 2 kg 的物块在粗糙水平面上受 10 N 水平拉力，动摩擦因数 0.2，求加速度",
        "iso_b": "电梯以 2 m/s^2 匀加速上升，求质量 60 kg 的人对地板的压力（超重分析）",
        "trap_shell": "马拉车加速前进时，比较马拉车的力与车拉马的力大小关系",
        "symptom": "轻绳突然剪断瞬间误认为弹簧弹力也立刻归零，导致瞬时加速度算错",
        "crystal": "牛顿第二定律具有瞬时性：轻绳/轻杆弹力可瞬间突变，但弹簧形变量不能突变，剪断瞬间弹簧弹力保持原值",
        "wrong_crystal": "作用力与反作用力永远等大反向，与物体是否加速或匀速无关",
    },
    {
        "id": "phys_momentum_cons", "subject": "physics",
        "concept": "动量守恒定律",
        "aliases": ["Conservation of Momentum m1v1 + m2v2 = m1v1' + m2v2'", "系统合外力为零（或内力远大于外力）时总动量守恒"],
        "confusable": "机械能守恒定律：只有重力或弹力做功时动能与势能总和不变",
        "iso_a": "光滑水平面上质量 2 kg 的滑块以 6 m/s 撞上静止的 4 kg 滑块并粘在一起，求共同速度",
        "iso_b": "质量 M 的小车静止在光滑冰面上，车上人水平跳出，求小车反冲速度",
        "trap_shell": "小球从光滑圆弧轨道顶端静止滑下，求到达底端时的速度大小",
        "symptom": "两球发生完全非弹性碰撞粘连在一起时错误地套用动能守恒列方程",
        "crystal": "碰撞过程内力远大于外力故动量守恒，但非弹性碰撞有机械能转化为内能，绝不能默认机械能守恒",
        "wrong_crystal": "系统机械能守恒要求除重力与弹簧弹力外其他力不做功或做功代数和为零",
    },
    {
        "id": "phys_work_energy", "subject": "physics",
        "concept": "动能定理",
        "aliases": ["Work-Energy Theorem W_total = ΔE_k = 1/2 mv2^2 - 1/2 mv1^2", "合外力做的总功等于物体动能的变化量"],
        "confusable": "动量定理 Impulse-Momentum Theorem I = FΔt = Δp",
        "iso_a": "物体沿粗糙斜面滑下高度 h 后在水平面滑行距离 s 停下，用动能定理求摩擦因数",
        "iso_b": "汽车以恒定功率从静止启动加速至速度 v 用时 t，求牵引力与阻力合功对应的位移",
        "trap_shell": "质量 0.5 kg 的球垂直撞墙反弹，碰撞时间 0.02 s，求墙对球的平均冲力",
        "symptom": "求变力曲线运动末速度时硬套匀变速运动学公式，忽略位移与总功可直接列动能定理",
        "crystal": "涉及位移、初末速度与变力/曲线路径时优先列动能定理 W_合 = ΔE_k，不遗漏重力功与摩擦力负功",
        "wrong_crystal": "涉及时间与平均冲击力时应使用动量定理 F_合·Δt = mv_2 - mv_1，并注意速度矢量的正负方向",
    },
    {
        "id": "phys_faraday_lenz", "subject": "physics",
        "concept": "法拉第电磁感应与楞次定律",
        "aliases": ["Faraday's law E = n ΔΦ/Δt and Lenz's law 增反减同来拒去留", "感应电动势大小与磁通量变化率成正比，方向阻碍磁通量变化"],
        "confusable": "安培力与左手定则 F = BIL sinθ：通电导体在磁场中受力方向判定",
        "iso_a": "闭合金属线框匀速进入匀强磁场区域，判断感应电流方向及感应电动势大小",
        "iso_b": "条形磁铁 N 极向下靠近闭合铜环时，分析铜环中的感应电流与磁铁受到的阻碍力",
        "trap_shell": "水平导轨上通有恒定电流 I 的金属棒置于竖直磁场中，求其受到的安培力方向",
        "symptom": "以为磁通量越大感应电动势就越大，混淆了 Φ 与变化率 ΔΦ/Δt",
        "crystal": "感应电动势取决于磁通量变化率 ΔΦ/Δt 而非磁通量 Φ 本身；楞次定律阻碍的是“变化”而非原磁场",
        "wrong_crystal": "左手定则用于判断通电导线安培力或运动电荷洛伦兹力方向，右手定则用于切割磁感线感应电流方向",
    },
    {
        "id": "phys_lorentz_circular", "subject": "physics",
        "concept": "带电粒子在匀强磁场中的圆周运动",
        "aliases": ["qvB = mv^2/R => R = mv/(qB), T = 2πm/(qB)", "洛伦兹力提供向心力且不做功，周期与速度无关"],
        "confusable": "带电粒子在匀强电场中的类平抛偏转：受恒定电场力 qE 做匀变速曲线运动",
        "iso_a": "质子与 α 粒子以相同速率垂直射入同一匀强磁场，求两者轨道半径与运动周期之比",
        "iso_b": "电子垂直进入有界矩形磁场区域，由几何圆心角求在磁场中的运动时间 t = (θ/2π)T",
        "trap_shell": "电子垂直射入平行板电容器匀强电场，求飞出极板时的侧移量 y",
        "symptom": "以为入射速度越大，粒子在磁场中转半圈的时间越短",
        "crystal": "洛伦兹力始终与速度垂直不做功，周期 T = 2πm/(qB) 与速率无关，运动时间只取决于轨迹圆心角 θ",
        "wrong_crystal": "在匀强电场中粒子做类平抛运动，运动时间由沿初速度方向的极板长度除以初速度决定",
    },
    {
        "id": "phys_ohm_closed_circuit", "subject": "physics",
        "concept": "闭合电路欧姆定律与动态电路分析",
        "aliases": ["Closed-circuit Ohm's law I = E/(R + r), U_ext = E - Ir", "含电源内阻电路的路端电压与串反并同动态分析"],
        "confusable": "部分电路欧姆定律 I = U/R（纯电阻元件伏安特性）",
        "iso_a": "电源电动势 E = 12 V、内阻 r = 1 Ω，滑动变阻器阻值增大时分析电流表与路端电压表示数变化",
        "iso_b": "已知电源电动势 E 与内阻 r，求外电阻 R 取何值时电源输出功率最大",
        "trap_shell": "将一段 10 Ω 电阻丝接在 5 V 理想稳压电源两端求电流",
        "symptom": "滑动变阻器阻值变大时误认为外电压不变，忘记电源内阻分压 Ir 减小导致路端电压升高",
        "crystal": "闭合电路中外电阻变化会改变总电流与内电压 Ir，必须从总电阻→总电流→内电压→路端电压顺序推导",
        "wrong_crystal": "非纯电阻电路（如电动机）中欧姆定律 I = U/R 不成立，总功率 UI 大于发热功率 I^2R",
    },
    {
        "id": "phys_ideal_gas", "subject": "physics",
        "concept": "理想气体状态方程与热力学第一定律",
        "aliases": ["Ideal gas law PV = nRT and First Law ΔU = Q + W", "气缸活塞等温等压绝热过程与内能变化"],
        "confusable": "热力学第二定律与熵增原理：热量不能自发从低温传向高温而不引起其他变化",
        "iso_a": "绝热气缸内一定质量理想气体被活塞快速压缩，判断气体温度与压强变化",
        "iso_b": "一定质量理想气体等压膨胀吸热 Q，比较吸收的热量与内能增量 ΔU 的大小",
        "trap_shell": "说明为什么不可能制成从单一热源吸热全部转化为功的永动机",
        "symptom": "理想气体等温膨胀时以为温度不变就既不吸热也不做功",
        "crystal": "理想气体内能只与温度有关：等温膨胀 ΔU = 0 但对外做功 W < 0，故必然吸热 Q = -W > 0",
        "wrong_crystal": "热力学第二定律限制方向性与效率上限，并不违背能量守恒",
    },
    {
        "id": "phys_photoelectric", "subject": "physics",
        "concept": "光电效应方程与截止频率",
        "aliases": ["Einstein photoelectric equation E_km = hν - W_0", "光电子最大初动能只与入射光频率有关，与光强无关"],
        "confusable": "玻尔氢原子能级跃迁 hν = E_m - E_n",
        "iso_a": "用频率 ν 的单色光照射逸出功 W_0 的金属，求遏止电压 U_c 与频率的关系斜率 h/e",
        "iso_b": "增大低于截止频率的红光光照强度，判断能否打出光电子",
        "trap_shell": "氢原子从 n = 3 能级跃迁到 n = 1 基态时最多辐射几种频率的光子",
        "symptom": "误以为只要把红光光照强度调得足够大就能发生光电效应并提高光电子最大初动能",
        "crystal": "能否发生光电效应及最大初动能 E_km 仅由入射光频率 ν 决定；光强只影响饱和光电流（单位时间光电子数）",
        "wrong_crystal": "一群氢原子从能级 n 跃迁最多发出 C(n,2) 种谱线，单个氢原子最多发出 n-1 种",
    },
    # --- Chemistry ---
    {
        "id": "chem_electro_galvanic", "subject": "chemistry",
        "concept": "原电池正负极与氧化还原判定",
        "aliases": ["Galvanic cell anode oxidation (-) and cathode reduction (+)", "原电池负极失电子发生氧化反应，正极得电子发生还原反应"],
        "confusable": "电解池阴阳极：阳极接电源正极发生氧化反应，阴极接电源负极发生还原反应",
        "iso_a": "铜锌稀硫酸原电池中，写出负极与正极电极反应式并指出电子与阴离子流向",
        "iso_b": "碱性氢氧燃料电池工作时，判断通入 H2 一极的极性及 OH- 离子迁移方向",
        "trap_shell": "用惰性电极电解饱和食盐水时写出阳极和阴极产物",
        "symptom": "在原电池里把阴离子移动方向说成移向正极，或者把电子说成穿过电解质溶液",
        "crystal": "原电池中电子只走外电路（负→正）绝不进溶液；溶液内阳离子移向正极、阴离子移向负极",
        "wrong_crystal": "电解池中阳极失电子氧化、阴极得电子还原，与原电池正负极命名相反但“阳氧阴还”恒成立",
    },
    {
        "id": "chem_le_chatelier", "subject": "chemistry",
        "concept": "化学平衡移动与勒夏特列原理",
        "aliases": ["Le Chatelier's Principle 平衡向减弱改变的方向移动", "温度压强浓度对可逆反应平衡转化率与平衡常数 K 的影响"],
        "confusable": "化学反应速率影响因素：催化剂同时同等倍数加快正逆反应速率但不改变平衡",
        "iso_a": "对放热气体分子数减少的反应 N2 + 3H2 ⇌ 2NH3，升高温度与增大压强分别如何移动平衡",
        "iso_b": "恒容密闭容器中充入惰性气体 He，判断可逆反应平衡是否移动",
        "trap_shell": "加入铁触媒催化剂后比较合成氨正逆反应速率及反应热 ΔH 的变化",
        "symptom": "恒容容器中充入不参与反应的氩气使总压增大，误判平衡向气体体积减小方向移动",
        "crystal": "恒容充入惰性气体不改变各反应物分压与浓度，平衡不移动；且平衡常数 K 只受温度影响，加压不改 K",
        "wrong_crystal": "催化剂降低活化能同等加快正逆速率，既不改变平衡移动方向也不改变反应焓变 ΔH",
    },
    {
        "id": "chem_ph_dilution", "subject": "chemistry",
        "concept": "弱酸弱碱电离平衡与稀释 pH 变化",
        "aliases": ["Weak acid dilution shifts ionization forward, ΔpH < 1 for 10x dilution", "醋酸等弱电解质加水稀释促进电离，pH 变化小于强酸"],
        "confusable": "盐类水解平衡：有弱才水解，越弱越水解，谁强显谁性",
        "iso_a": "pH 均为 2 的盐酸与醋酸分别加水稀释 100 倍，比较稀释后的 pH 大小",
        "iso_b": "等体积等 pH 的盐酸和醋酸分别与足量锌粒反应，比较初始速率与总氢气产量",
        "trap_shell": "判断 CH3COONa 水溶液显碱性并写出水解离子方程式",
        "symptom": "认为 pH = 2 的醋酸稀释 100 倍后 pH 直接变成 4",
        "crystal": "弱酸存在未电离分子储备，稀释促进电离补充 H+，故 pH=2 的弱酸稀释 100 倍后 2 < pH < 4 且总中和能力远大于同 pH 强酸",
        "wrong_crystal": "强酸弱碱盐水解显酸性、弱酸强碱盐水解显碱性，升温促进水解",
    },
    {
        "id": "chem_ionic_equation", "subject": "chemistry",
        "concept": "离子方程式书写与拆分规则",
        "aliases": ["Ionic equation splitting rules: strong electrolytes split, weak/insoluble/gases stay intact", "强酸强碱可溶盐拆写，沉淀弱电解质气体氧化物保留化学式"],
        "confusable": "氧化还原方程式电子得失守恒配平",
        "iso_a": "写出碳酸钙与稀盐酸反应及醋酸与氢氧化钠反应的离子方程式",
        "iso_b": "判断 Fe 与稀盐酸反应写成 2Fe + 6H+ = 2Fe3+ + 3H2↑ 的错误原因",
        "trap_shell": "用化合价升降法配平 KMnO4 + HCl(浓) -> KCl + MnCl2 + Cl2↑ + H2O",
        "symptom": "把碳酸钙 CaCO3 或弱酸 CH3COOH 拆成离子写进离子方程式，或未配平电荷守恒",
        "crystal": "离子方程式必须同时满足客观事实、拆分准确（难溶物与弱酸弱碱不拆）、原子守恒与电荷守恒四重检验",
        "wrong_crystal": "氧化还原配平必须让化合价升高总数等于降低总数，再补水与 H+/OH- 配平氧氢",
    },
    {
        "id": "chem_molar_concentration", "subject": "chemistry",
        "concept": "物质的量浓度与阿伏加德罗常数陷阱",
        "aliases": ["Molarity c = n/V and V_m = 22.4 L/mol STP gas-only constraint", "标况 22.4 L/mol 仅适用于气体且需区分溶质与溶剂体积"],
        "confusable": "质量分数与溶解度换算 w = s / (100 + s)",
        "iso_a": "判断标准状况下 22.4 L 水或 SO3 所含分子数是否为 N_A",
        "iso_b": "配制 100 mL 1.0 mol/L NaCl 溶液时，定容俯视刻度线对浓度的影响",
        "trap_shell": "已知 20℃ 时硝酸钾溶解度为 31.6 g，求该温度下饱和溶液质量分数",
        "symptom": "见到标况下 22.4 L H2O、CCl4 或 SO3 直接除以 22.4 算成 1 mol",
        "crystal": "22.4 L/mol 严格要求同时满足“标准状况 (0℃, 101 kPa)”和“气态物质”；水、CCl4、苯、SO3 在标况下均非气体",
        "wrong_crystal": "定容俯视导致溶液体积偏小从而浓度偏高，仰视导致体积偏大浓度偏低",
    },
    # --- Biology ---
    {
        "id": "bio_mitosis_meiosis", "subject": "biology",
        "concept": "有丝分裂与减数分裂图像辨析",
        "aliases": ["Mitosis vs Meiosis chromosome behavior: homologous pairing & separation", "同源染色体联会分离是减数第一次分裂独有特征"],
        "confusable": "DNA 复制与转录翻译（中心法则基因表达过程）",
        "iso_a": "观察二倍体动物细胞分裂图，看到同源染色体移向两极且着丝粒未分裂，判断所处时期",
        "iso_b": "对比有丝分裂后期与减数第二次分裂后期细胞中是否存在同源染色体",
        "trap_shell": "比较真核细胞 DNA 复制与 RNA 转录所需的酶与碱基配对差异",
        "symptom": "把减数第二次分裂后期着丝粒分裂、姐妹染色单体分开误判为有丝分裂后期",
        "crystal": "区分分裂时期看两步：先看细胞一极有无同源染色体（无则为减二），再看有无联会/同源分离（有则为减一）",
        "wrong_crystal": "DNA 复制需要解旋酶与 DNA 聚合酶，转录只需 RNA 聚合酶且 U 替代 T",
    },
    {
        "id": "bio_photosynthesis_resp", "subject": "biology",
        "concept": "光合作用光反应暗反应与呼吸速率辨析",
        "aliases": ["True photosynthesis = Net photosynthesis + Respiration, light vs Calvin cycle", "总光合速率等于净光合速率加呼吸速率，CO2 突然中断时 C3 降 C5 升"],
        "confusable": "细胞有氧呼吸与无氧呼吸的场所及 ATP 产出部位",
        "iso_a": "光照下植物突然停止供应 CO2，分析叶绿体中 C3 和 C5 化合物含量的瞬间变化",
        "iso_b": "由黑暗中 O2 吸收速率与光照下 O2 释放速率计算植物真正光合产氧速率",
        "trap_shell": "酵母菌在无氧条件下分解葡萄糖产生酒精和 CO2 的场所及能量去向",
        "symptom": "把题干测得的“从外界吸收 CO2 速率”直接当成总光合速率，漏加呼吸速率",
        "crystal": "测得的气体吸收/释放速率通常是净光合速率；总光合 = 净光合 + 呼吸，且突然断光时 C3 升 C5 降、断 CO2 时 C3 降 C5 升",
        "wrong_crystal": "无氧呼吸仅在第一阶段产生少量 ATP，第二阶段不生成 ATP",
    },
    {
        "id": "bio_mendel_sex_linked", "subject": "biology",
        "concept": "伴性遗传与常染色体遗传系谱图判定",
        "aliases": ["Pedigree analysis: autosomal vs X-linked dominant/recessive inheritance", "无中生有为隐性、女病父子必病判伴 X 隐性，有中生无为显性"],
        "confusable": "基因自由组合定律 9:3:3:1 及其变式（如 9:6:1, 9:7）",
        "iso_a": "系谱图中双亲正常生出患病女儿，判断该遗传病的显隐性与染色体位置",
        "iso_b": "已知某单基因遗传病中患病男性的母亲和女儿全部患病，推断最可能的遗传方式",
        "trap_shell": "两对独立遗传基因杂合子自交后代出现 9:7 性状分离比的原因分析",
        "symptom": "见到双亲正常生患病女儿仍判成伴 X 隐性遗传",
        "crystal": "无中生有为隐性，若女儿患病而父亲正常则必为常染色体隐性（因为伴 X 隐性女患者的父亲必患病）",
        "wrong_crystal": "两对基因自由组合变式之和为 16 时仍遵循自由组合定律，只是基因互作合并了表现型",
    },
    # --- Computer Science ---
    {
        "id": "cs_dfs_bfs", "subject": "cs",
        "concept": "广度优先搜索 BFS 与无权图最短路径",
        "aliases": ["BFS queue level-order traversal guarantees shortest path in unweighted graph", "队列实现按层扩展，首次入队即无权图最短路"],
        "confusable": "深度优先搜索 DFS：栈或递归一条路走到底，适合拓扑排序与连通分量但不能直接求最短路",
        "iso_a": "给定 0/1 迷宫网格，求从起点到终点的最少移动步数",
        "iso_b": "词梯问题：每次只改一个字母，求从 beginWord 变到 endWord 的最短转换序列长度",
        "trap_shell": "判断有向图是否存在环并输出一个合法的拓扑排序序列",
        "symptom": "写 BFS 时在出队而不是入队时才标记 visited，导致同一节点被重复多次压入队列超时",
        "crystal": "BFS 必须在节点入队瞬间立刻标记 visited，否则同层多个前驱会重复入队引发指数级队列膨胀",
        "wrong_crystal": "带正权边图求单源最短路径需用 Dijkstra 优先队列，不能用普通无权 BFS",
    },
    {
        "id": "cs_dijkstra_neg", "subject": "cs",
        "concept": "Dijkstra 最短路径与非负权边前提",
        "aliases": ["Dijkstra priority-queue greedy shortest path requires non-negative edge weights", "最小堆贪心松弛单源最短路，严禁存在负权边"],
        "confusable": "Bellman-Ford / SPFA 算法：支持负权边并能检测负权环",
        "iso_a": "正权有向网络中给定源点 s，用最小堆高效计算到所有节点的最短距离",
        "iso_b": "城市公路网各路段耗时均为正数，求从起点到终点的最少通行时间",
        "trap_shell": "汇率套利图中边权存在负数，判断图中是否存在负权环",
        "symptom": "在含负权边的有向图上使用 Dijkstra 导致已弹出节点的距离后续无法被更短负权路径更新",
        "crystal": "Dijkstra 的贪心正确性依赖“所有边权 ≥ 0”；一旦存在负权边必须改用 Bellman-Ford 或 SPFA",
        "wrong_crystal": "Floyd-Warshall 适合顶点数较小的全源最短路，核心是中转点 k 必须在最外层循环",
    },
    {
        "id": "cs_dp_knapsack", "subject": "cs",
        "concept": "0-1 背包一维滚动数组逆序遍历",
        "aliases": ["0-1 knapsack 1D DP iterates capacity backward from W down to w_i", "空间压缩一维数组必须从大到小遍历容量防止同一物品重复选取"],
        "confusable": "完全背包问题：每种物品无限件，一维容量需从小到大正序遍历",
        "iso_a": "给定 N 件各仅有一件的物品重量与价值，容量上限 W，用 O(W) 空间求最大价值",
        "iso_b": "分割等和子集问题：判断数组能否拆分为两个元素和相等的子集",
        "trap_shell": "零钱兑换问题：每种硬币数量无限，求凑出总金额的方案数",
        "symptom": "0-1 背包一维 DP 把内层容量循环写成正序 for j in range(w, W+1)，结果把同一物品选了多次",
        "crystal": "0-1 背包压成一维数组后容量必须逆序遍历以保证 dp[j - w] 来自上一层；正序遍历会变成完全背包",
        "wrong_crystal": "求组合数时外层遍历物品内层遍历容量，求排列数时外层遍历容量内层遍历物品",
    },
    {
        "id": "cs_binary_search_bounds", "subject": "cs",
        "concept": "二分查找区间不变量与死循环边界",
        "aliases": ["Binary search loop invariant [lo, hi] vs [lo, hi) and lower_bound", "有序数组二分定位首个满足条件的下界，防 mid 取整死循环"],
        "confusable": "双指针滑动窗口：维护满足单调性的连续子数组区间",
        "iso_a": "在含重复元素的升序数组中找到目标值第一次出现的下标（lower_bound）",
        "iso_b": "最小化最大值问题：给定运载天数上限，二分答案求船只最小运载能力",
        "trap_shell": "求正整数数组中和大于等于 target 的最短连续子数组长度",
        "symptom": "写闭区间二分 lo = mid 时用向下取整 mid = (lo + hi) // 2，剩两个元素时无限死循环",
        "crystal": "二分查找若分支出现 lo = mid 则必须向上取整 mid = (lo + hi + 1) // 2，或统一采用左闭右开 [lo, hi) 模板更新 lo = mid + 1, hi = mid",
        "wrong_crystal": "滑动窗口仅适用于扩张/收缩具有单调性的问题，数组含负数时前缀和不再单调",
    },
    # --- English Grammar & Politics/Logic (broadening beyond pure STEM to full Mangekyo curriculum!) ---
    {
        "id": "eng_non_finite_participle", "subject": "english",
        "concept": "非谓语动词现在分词与过去分词逻辑主语判定",
        "aliases": ["Non-finite verb: V-ing active vs V-ed passive relative to logical subject", "分清句子已有谓语，按逻辑主语主动用 doing、被动用 done"],
        "confusable": "定语从句关系代词 which / that 与关系副词 where / when 选择",
        "iso_a": "____ from the top of the hill, the city looks magnificent (Seeing / Seen)",
        "iso_b": "The bridge ____ last year has greatly shortened the commute (building / built)",
        "trap_shell": "This is the laboratory ____ we conducted our first experiment (which / where)",
        "symptom": "看到句首有逗号直接选 Seeing from the hill，没有核对主句主语 the city 与 see 之间是被动关系",
        "crystal": "非谓语分词作状语时必须找主句主语作逻辑主语：the city 是“被看”故用过去分词 Seen，绝不能只凭中文语感选主动",
        "wrong_crystal": "定语从句选 which 还是 where 要看从句本身是否缺主语/宾语，缺主宾用 which，成分完整用 where",
    },
    {
        "id": "eng_subjunctive_wish", "subject": "english",
        "concept": "虚拟语气对过去与现在事实相反的时态后退",
        "aliases": ["Subjunctive mood: past counterfactual had done / would have done", "与现在相反用一般过去时/were，与过去相反用 had done"],
        "confusable": "真实条件状语从句主将从现（If it rains tomorrow, we will stay）",
        "iso_a": "If I ____ harder last term, I would have passed the calculus exam (studied / had studied)",
        "iso_b": "I wish I ____ how to solve this differential equation right now (know / knew)",
        "trap_shell": "If she ____ the train tomorrow morning, she will arrive before noon (catches / will catch)",
        "symptom": "对过去事实虚拟时在 if 从句里错用一般过去时 studied 而非过去完成时 had studied",
        "crystal": "虚拟语气遵循“时态倒退一格”：对现在相反用过去式/were，对过去相反从句用 had done、主句用 would have done",
        "wrong_crystal": "真实条件句与时间状语从句遵循主将从现，if 引导的条件从句不能直接用 will",
    },
    {
        "id": "pol_materialism_dialectics", "subject": "politics",
        "concept": "唯物辩证法矛盾的普遍性与特殊性",
        "aliases": ["具体问题具体分析、矛盾普遍性寓于特殊性之中", "Dialectical contradiction: universality resides in particularity"],
        "confusable": "唯物史观：社会存在决定社会意识，人民群众是历史创造者",
        "iso_a": "先在部分城市开展试点改革再总结共性经验向全国推广，体现什么哲学原理",
        "iso_b": "结合本地资源禀赋因地制宜发展特色产业，分析其方法论依据",
        "trap_shell": "随着数字经济发展，网络新词不断涌现，体现社会存在与社会意识的关系",
        "symptom": "答题时把“普遍性寓于特殊性之中”写反成“特殊性寓于普遍性之中”",
        "crystal": "共性寓于个性之中（普遍性寓于特殊性之中），并通过特殊性表现出来；切忌写反包含方向",
        "wrong_crystal": "生产关系一定要适合生产力状况，上层建筑一定要适合经济基础状况，二者切勿张冠李戴",
    },
    {
        "id": "pol_supply_demand_curve", "subject": "politics",
        "concept": "需求曲线点移动与线平移辨析",
        "aliases": ["Movement along demand curve (price change) vs Shift of demand curve (non-price factor)", "商品自身价格变动引起点移动，收入偏好或替代品价格变动引起整条线平移"],
        "confusable": "互补品与替代品价格联动：替代品涨价本品需求增，互补品涨价本品需求减",
        "iso_a": "新能源车补贴政策出台导致同等价格下销量大增，选择正确的需求曲线图示",
        "iso_b": "某商品因促销降价引发购买量增加，判断曲线上发生的是点移动还是线右移",
        "trap_shell": "汽油价格大幅上涨后，传统燃油汽车的市场需求曲线如何移动",
        "symptom": "商品自身降价导致需求量增加时错选了需求曲线向右平移的图像",
        "crystal": "纵轴本身就是价格 P：自身价格变化只沿原曲线做点移动；只有价格以外的因素（补贴、收入、偏好）才引起整条曲线左右平移",
        "wrong_crystal": "互补品价格与本品需求反方向变动，替代品价格与本品需求同方向变动",
    },
    # --- More Math & Physics to reach rich 32+ concept families (24 train / 8 strictly unseen test!) ---
    {
        "id": "math_taylor_series", "subject": "math",
        "concept": "泰勒展开与麦克劳林公式",
        "aliases": ["Taylor / Maclaurin expansion e^x = 1 + x + x^2/2!, sin x = x - x^3/6 + o(x^3)", "用多项式局部逼近高阶无穷小求极限"],
        "confusable": "拉格朗日中值定理：f(b) - f(a) = f'(ξ)(b - a)",
        "iso_a": "利用麦克劳林展开求 lim(x->0) (e^x - 1 - x - x^2/2) / x^3",
        "iso_b": "展开 cos x 至 x^4 项计算 lim(x->0) (cos x - 1 + x^2/2) / x^4",
        "trap_shell": "证明当 x > 0 时 ln(1 + x) < x（利用中值定理）",
        "symptom": "分母是 x^3 时把分子 sin x 只展开到第一项 x 就截断，丢失了 -x^3/6 主项",
        "crystal": "泰勒展开求 0/0 极限应按“上下同阶”原则展开至分母同阶幂次，确保首个非零系数不被截断",
        "wrong_crystal": "拉格朗日中值定理要求函数在闭区间连续、开区间可导，不可导点不能直接套用",
    },
    {
        "id": "math_permutation_combination", "subject": "math",
        "concept": "排列组合捆绑法与插空法",
        "aliases": ["Adjacent grouping (捆绑法) vs Non-adjacent insertion (插空法) in combinatorics", "相邻问题先捆绑再内部排列，不相邻问题先排其余再插空"],
        "confusable": "隔板法（相同元素分给不同对象，每人至少一个用 C(n-1, k-1)）",
        "iso_a": "6 名同学排成一排，其中甲乙必须相邻、丙丁不能相邻，共有多少种排法",
        "iso_b": "3 本不同数学书与 4 本不同语文书排书架，要求数学书两两不相邻的排法总数",
        "trap_shell": "将 10 个完全相同的名额分给 4 个班级，每班至少 1 个名额有多少种分法",
        "symptom": "捆绑法把相邻的甲乙看成一个整体后忘记乘以内部排列 A(2,2) = 2",
        "crystal": "相邻用捆绑法切记乘以内部排列数；不相邻用插空法先排无限制元素，切忌把相异元素误套隔板法",
        "wrong_crystal": "隔板法仅适用于完全相同的元素分配，若元素各不相同需先分组再分配",
    },
    {
        "id": "phys_circular_vertical", "subject": "physics",
        "concept": "竖直面圆周运动最高点临界条件",
        "aliases": ["Vertical circular motion top critical velocity: string v >= sqrt(gR) vs rod v >= 0", "轻绳模型最高点最小速度 √(gR)，轻杆模型最高点速度可为零"],
        "confusable": "万有引力与第一宇宙速度 v = sqrt(GM/R) = 7.9 km/s",
        "iso_a": "轻绳系小球在竖直面内做半径 R 的圆周运动，求恰好通过最高点时的速度与最低点拉力",
        "iso_b": "汽车驶过半径 R 的拱形桥顶不飞离桥面时允许的最大行驶速度",
        "trap_shell": "计算近地卫星绕地球做匀速圆周运动所需的环绕速度",
        "symptom": "轻杆连接小球过竖直圆周最高点时仍套用轻绳条件 v_min = √(gR)",
        "crystal": "轻绳/外轨只能提供向下拉力/压力故最高点临界 v = √(gR)；轻杆/管道可提供向上支持力故最高点临界速度为 0",
        "wrong_crystal": "第一宇宙速度是最大环绕速度也是最小发射速度，轨道越高线速度越小",
    },
    {
        "id": "chem_redox_oxidizing_order", "subject": "chemistry",
        "concept": "氧化性还原性强弱比较规律",
        "aliases": ["强氧化剂 + 强还原剂 -> 弱还原产物 + 弱氧化产物", "Redox strength ordering: Oxidant > Oxidation product"],
        "confusable": "金属活动性顺序表与酸碱置换反应",
        "iso_a": "已知 2Fe3+ + 2I- = 2Fe2+ + I2 与 2Fe2+ + Br2 = 2Fe3+ + 2Br-，排列 Br2、Fe3+、I2 的氧化性强弱",
        "iso_b": "向 FeBr2 溶液中通入少量 Cl2 时，判断 Fe2+ 与 Br- 谁优先被氧化",
        "trap_shell": "判断铜片投入稀盐酸中是否会产生氢气",
        "symptom": "氧化剂优先反应顺序把还原性弱的离子排在前面，导致少量氯气与 FeBr2 离子方程式写错",
        "crystal": "氧化还原反应遵循“强者先行”：还原性 I- > Fe2+ > Br- > Cl-，故少量 Cl2 通入 FeBr2 优先氧化 Fe2+",
        "wrong_crystal": "金属活动性顺序中氢后金属不与非氧化性酸发生置换产氢，但可与浓硫酸或硝酸发生氧化还原",
    },
    {
        "id": "bio_nerve_action_potential", "subject": "biology",
        "concept": "神经纤维静息电位与动作电位离子流动",
        "aliases": ["Resting potential K+ efflux (外正内负) vs Action potential Na+ influx (外负内正)", "静息靠 K+ 外流协助扩散，动作电位靠 Na+ 内流协助扩散"],
        "confusable": "突触间化学信号传递：神经递质胞吐单向传递（电→化→电）",
        "iso_a": "降低细胞外液 Na+ 浓度后，分析神经纤维动作电位峰值的变化趋势",
        "iso_b": "判断静息电位形成与动作电位去极化过程中离子跨膜运输是否消耗 ATP",
        "trap_shell": "解释为什么兴奋在两个神经元之间只能由轴突末梢传向下一神经元胞体或树突",
        "symptom": "误以为动作电位形成时 Na+ 内流是消耗 ATP 的主动运输",
        "crystal": "静息电位 K+ 外流与动作电位 Na+ 内流均顺浓度梯度经通道蛋白进行，属于不耗能的协助扩散；恢复浓度差才靠钠钾泵主动运输",
        "wrong_crystal": "兴奋在神经纤维上可双向传导，但在突触间因递质仅由突触前膜释放而严格单向传递",
    },
    {
        "id": "cs_hash_collision_complexity", "subject": "cs",
        "concept": "哈希表均摊复杂度与最坏退化分析",
        "aliases": ["Hash table O(1) average lookup vs O(n) worst-case collision degradation", "散列表拉链法/开放定址法冲突处理与负载因子扩容"],
        "confusable": "平衡二叉搜索树 AVL / 红黑树：最坏情况严格保证 O(log n) 有序查询",
        "iso_a": "说明为什么哈希表在负载因子超过阈值时必须 rehash，以及全碰撞时的查询时间复杂度",
        "iso_b": "给定无序整数数组求两数之和为 target，用哈希表将 O(n^2) 优化至 O(n)",
        "trap_shell": "需要实时维护动态集合并频繁查询区间 [L, R] 内元素个数，应选用什么数据结构",
        "symptom": "误以为哈希表在任何输入下都是严格 O(1) 且天然支持有序范围查询",
        "crystal": "哈希表仅在均匀散列假设下均摊 O(1)，极端哈希碰撞会退化到 O(n)，且不支持范围查询（范围查询应选平衡树）",
        "wrong_crystal": "平衡二叉搜索树每次插入删除严格 O(log n) 且中序遍历天然有序",
    },
    {
        "id": "math_prob_conditional_indep", "subject": "math",
        "concept": "互斥事件与相互独立事件的本质区别",
        "aliases": ["Mutually exclusive P(AB)=0 vs Independent P(AB)=P(A)P(B)", "两个正概率事件互斥则必然不独立"],
        "confusable": "二项分布 B(n, p) 独立重复试验概率公式 C(n,k) p^k (1-p)^(n-k)",
        "iso_a": "已知 P(A) = 0.4, P(B) = 0.5，分别在 A, B 互斥与 A, B 独立两种情况下求 P(A∪B)",
        "iso_b": "判断“若 P(A)>0, P(B)>0 且 A 与 B 互斥，则 A 与 B 相互独立”这一命题的真假",
        "trap_shell": "某射手每次命中率 0.7 且各次独立，求连射 5 次恰好命中 3 次的概率",
        "symptom": "把互斥事件当成独立事件，看到互斥就直接算 P(AB) = P(A)P(B)",
        "crystal": "互斥指“不能同时发生”（P(AB)=0），独立指“互不影响”（P(AB)=P(A)P(B)）；两个非零概率事件互斥就不可能独立",
        "wrong_crystal": "二项分布要求每次试验独立且成功率恒定，无放回抽样应改用超几何分布",
    },
    {
        "id": "phys_hooke_work_spring", "subject": "physics",
        "concept": "弹簧弹力变力做功与弹性势能",
        "aliases": ["Spring elastic potential energy E_p = 1/2 k x^2, variable force F = kx", "胡克定律线性变力用平均力或 F-x 面积求功"],
        "confusable": "重力势能 E_p = mgh 与参考零势能面选取",
        "iso_a": "劲度系数 k = 200 N/m 的弹簧从原长缓慢拉长 0.1 m，求拉力做的功",
        "iso_b": "压缩量 x 的弹簧弹出质量 m 的滑块，求滑块脱离弹簧瞬间获得的最大动能",
        "trap_shell": "质量 2 kg 的物体从 5 m 高处下落到 2 m 高处，求重力势能变化量",
        "symptom": "计算把弹簧拉长 x 的功直接用末态弹力乘位移 W = kx · x = kx^2，忘记乘 1/2",
        "crystal": "弹簧弹力 F = kx 随形变量线性变化而非恒力，做功为 F-x 图像三角形面积 1/2 kx^2，不能用最大力直接乘位移",
        "wrong_crystal": "重力势能变化量 ΔE_p = -W_G 与零势能面选取无关，但重力势能绝对值依赖参考面",
    },
]


def build_curated_splits(seed: int = 42) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Strict concept-family-disjoint 75/25 split (24 train families, 8 completely unseen test families)."""
    rng = random.Random(seed)
    by_subj: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for fam in STEM_FAMILIES:
        by_subj[fam["subject"]].append(fam)
    train_fams, test_fams = [], []
    for subj in sorted(by_subj):
        items = list(by_subj[subj])
        rng.shuffle(items)
        n_test = max(1, round(len(items) * 0.25))
        test_fams.extend(items[:n_test])
        train_fams.extend(items[n_test:])
    # Verify zero family overlap
    assert not ({f["id"] for f in train_fams} & {f["id"] for f in test_fams})
    return train_fams, test_fams


def family_to_triplets(fams: list[dict[str, Any]], rng: random.Random) -> list[tuple[str, str, str]]:
    """Expand curated STEM families into (anchor, positive, hard_negative) triplets across all 3 Mangekyo tasks."""
    triplets: list[tuple[str, str, str]] = []
    by_subj: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for f in fams:
        by_subj[f["subject"]].append(f)

    for f in fams:
        same_subj_others = [o for o in by_subj[f["subject"]] if o["id"] != f["id"]]
        # Task 1: Concept alias / cross-notation vs confusable neighbor (symmetric!)
        for al in f["aliases"]:
            triplets.append((f["concept"], al, f["confusable"]))
            triplets.append((al, f["concept"], f["confusable"]))
        if len(f["aliases"]) >= 2:
            triplets.append((f["aliases"][0], f["aliases"][1], f["confusable"]))

        # Task 2: Isomorphic problem equivalence vs surface-shell trap & same-subject different concept
        triplets.append((f["iso_a"], f["iso_b"], f["trap_shell"]))
        triplets.append((f["iso_b"], f["iso_a"], f["trap_shell"]))
        triplets.append((f["iso_a"], f["concept"] + "：" + f["aliases"][0], f["confusable"]))
        triplets.append((f["iso_b"], f["concept"] + "：" + f["aliases"][0], f["confusable"]))

        # Task 3: Wrong-problem symptom -> mistakeCrystal vs same-chapter wrong crystal
        triplets.append((f["symptom"], f["crystal"], f["wrong_crystal"]))
        triplets.append((f["crystal"], f["symptom"], f["wrong_crystal"]))
        triplets.append((f["symptom"], f["concept"] + " — " + f["crystal"], f["confusable"]))

        # Cross-family same-subject hard negatives
        for other in rng.sample(same_subj_others, k=min(2, len(same_subj_others))):
            triplets.append((f["iso_a"], f["iso_b"], other["iso_a"]))
            triplets.append((f["symptom"], f["crystal"], other["crystal"]))
            triplets.append((f["concept"], f["aliases"][0], other["concept"]))
    return triplets


def load_public_stem_triplets(dry_run: bool, seed: int = 42) -> tuple[list[tuple[str, str, str]], list[tuple[str, str, str]]]:
    """Load real public STEM/math datasets from HuggingFace on Kaggle GPU with graceful fallback."""
    if dry_run:
        return [], []
    rng = random.Random(seed)
    train_t: list[tuple[str, str, str]] = []
    test_t: list[tuple[str, str, str]] = []
    try:
        from datasets import load_dataset
    except ImportError:
        return [], []

    # 1. C-Eval Chinese STEM subjects (real Gaokao / university STEM questions!)
    ceval_subjects = [
        "high_school_mathematics", "high_school_physics", "high_school_chemistry", "high_school_biology",
        "middle_school_mathematics", "middle_school_physics", "middle_school_chemistry",
        "college_mathematics", "discrete_mathematics", "operating_system", "computer_architecture",
    ]
    ceval_by_subj: dict[str, list[dict[str, str]]] = defaultdict(list)
    for subj in ceval_subjects:
        try:
            ds = load_dataset("ceval/ceval-exam", subj, split="val", trust_remote_code=False)
            for row in ds:
                q = str(row.get("question", "")).strip()
                exp = str(row.get("explanation", "")).strip()
                if len(q) >= 10:
                    ceval_by_subj[subj].append({"q": q[:420], "exp": exp[:420], "subj": subj})
        except Exception as exc:
            print(f"[data] ceval/{subj} skipped: {exc}", flush=True)

    loaded_subjs = sorted(ceval_by_subj.keys())
    if len(loaded_subjs) >= 4:
        print(f"[data] loaded C-Eval STEM: {sum(len(v) for v in ceval_by_subj.values())} items across {len(loaded_subjs)} subjects", flush=True)
        for subj in loaded_subjs:
            items = list(ceval_by_subj[subj])
            rng.shuffle(items)
            split_idx = int(len(items) * 0.8)
            other_subjs = [s for s in loaded_subjs if s != subj]
            for is_test, bucket in [(False, items[:split_idx]), (True, items[split_idx:])]:
                target = test_t if is_test else train_t
                for i, item in enumerate(bucket):
                    neg_subj = rng.choice(other_subjs)
                    neg_item = rng.choice(ceval_by_subj[neg_subj])
                    if item["exp"] and len(item["exp"]) >= 12:
                        target.append((item["q"], item["exp"], neg_item["exp"] or neg_item["q"]))
                    if len(bucket) >= 2:
                        peer = bucket[(i + 1) % len(bucket)]
                        target.append((item["q"], peer["q"], neg_item["q"]))

    # 2. GSM8K math reasoning (problem <-> solution skeleton, hard negative = different math problem)
    try:
        ds_gsm = load_dataset("openai/gsm8k", "main", split="train[:1600]")
        gsm_rows = [{"q": str(r["question"]).strip()[:420], "a": str(r["answer"]).strip()[:420]} for r in ds_gsm]
        rng.shuffle(gsm_rows)
        n_tr = int(len(gsm_rows) * 0.85)
        for is_test, bucket in [(False, gsm_rows[:n_tr]), (True, gsm_rows[n_tr:])]:
            target = test_t if is_test else train_t
            for i, row in enumerate(bucket):
                neg = bucket[(i + 17) % len(bucket)]
                target.append((row["q"], row["a"], neg["a"]))
        print(f"[data] loaded GSM8K: {len(gsm_rows)} math reasoning pairs", flush=True)
    except Exception as exc:
        print(f"[data] gsm8k skipped: {exc}", flush=True)

    return train_t, test_t


def _cos(a: list[float], b: list[float]) -> float:
    dot = sum(x * y for x, y in zip(a, b))
    na = math.sqrt(sum(x * x for x in a)) or 1e-12
    nb = math.sqrt(sum(y * y for y in b)) or 1e-12
    return dot / (na * nb)


def _roc_auc(pos_scores: list[float], neg_scores: list[float]) -> float:
    if not pos_scores or not neg_scores:
        return 0.5
    paired = sorted([(s, 1) for s in pos_scores] + [(s, 0) for s in neg_scores], key=lambda t: t[0])
    rank_sum = 0.0
    i = 0
    while i < len(paired):
        j = i
        while j < len(paired) and paired[j][0] == paired[i][0]:
            j += 1
        avg_rank = 0.5 * (i + 1 + j)
        rank_sum += sum(1 for k in range(i, j) if paired[k][1] == 1) * avg_rank
        i = j
    return (rank_sum - len(pos_scores) * (len(pos_scores) + 1) / 2.0) / (len(pos_scores) * len(neg_scores))


def evaluate_model(
    model: Any,
    test_fams: list[dict[str, Any]],
    public_test_triplets: list[tuple[str, str, str]],
    truncate_dim: int | None = None,
) -> dict[str, Any]:
    """Evaluate strictly on UNSEEN test concept families + UNSEEN public STEM triplets."""
    def enc(texts: list[str]) -> list[list[float]]:
        vecs = model.encode(texts, normalize_embeddings=False, convert_to_numpy=True, show_progress_bar=False)
        out = []
        for v in vecs:
            arr = v[:truncate_dim].tolist() if truncate_dim else v.tolist()
            nrm = math.sqrt(sum(x * x for x in arr)) or 1e-12
            out.append([x / nrm for x in arr])
        return out

    # 1. Concept Alias Dedup vs Confusable Separation (aligned to entity-resolver duplicateMinScore = 0.72)
    pos_sims, neg_sims = [], []
    for f in test_fams:
        c_vec = enc([f["concept"]])[0]
        al_vecs = enc(f["aliases"])
        cf_vec = enc([f["confusable"]])[0]
        for av in al_vecs:
            pos_sims.append(_cos(c_vec, av))
        neg_sims.append(_cos(c_vec, cf_vec))
        for other in test_fams:
            if other["id"] != f["id"] and other["subject"] == f["subject"]:
                neg_sims.append(_cos(c_vec, enc([other["concept"]])[0]))

    alias_recall_072 = sum(1 for s in pos_sims if s >= 0.72) / max(1, len(pos_sims))
    confusable_false_merge_072 = sum(1 for s in neg_sims if s >= 0.72) / max(1, len(neg_sims))

    # 2. Isomorphic Problem Retrieval vs Surface-Shell Trap (corpus = all iso_b + all trap_shell of unseen families)
    iso_queries = [f["iso_a"] for f in test_fams]
    iso_corpus = [f["iso_b"] for f in test_fams] + [f["trap_shell"] for f in test_fams]
    q_vecs = enc(iso_queries)
    c_vecs = enc(iso_corpus)
    iso_r1, iso_mrr, trap_wins = 0.0, 0.0, 0.0
    n_f = len(test_fams)
    for i in range(n_f):
        scores = [(_cos(q_vecs[i], c_vecs[j]), j) for j in range(len(iso_corpus))]
        scores.sort(key=lambda t: -t[0])
        rank = next(r + 1 for r, (_, j) in enumerate(scores) if j == i)
        if rank == 1:
            iso_r1 += 1.0
        iso_mrr += 1.0 / rank
        if _cos(q_vecs[i], c_vecs[i]) > _cos(q_vecs[i], c_vecs[n_f + i]):
            trap_wins += 1.0

    # 3. Wrong-Problem Symptom -> Mistake Crystal Retrieval (corpus = all crystals + wrong_crystals of unseen families)
    sym_queries = [f["symptom"] for f in test_fams]
    crys_corpus = [f["crystal"] for f in test_fams] + [f["wrong_crystal"] for f in test_fams]
    sq_vecs = enc(sym_queries)
    sc_vecs = enc(crys_corpus)
    crys_r1, crys_r3, crys_mrr = 0.0, 0.0, 0.0
    for i in range(n_f):
        scores = [(_cos(sq_vecs[i], sc_vecs[j]), j) for j in range(len(crys_corpus))]
        scores.sort(key=lambda t: -t[0])
        rank = next(r + 1 for r, (_, j) in enumerate(scores) if j == i)
        if rank == 1:
            crys_r1 += 1.0
        if rank <= 3:
            crys_r3 += 1.0
        crys_mrr += 1.0 / rank

    # 4. Held-out Public STEM Triplet Win Rate
    pub_win = float("nan")
    if public_test_triplets:
        sample = public_test_triplets[:400]
        a_v = enc([t[0] for t in sample])
        p_v = enc([t[1] for t in sample])
        n_v = enc([t[2] for t in sample])
        pub_win = sum(1 for a, p, n in zip(a_v, p_v, n_v) if _cos(a, p) > _cos(a, n)) / len(sample)

    return {
        "dim": truncate_dim or len(q_vecs[0]),
        "concept_dedup": {
            "roc_auc": round(_roc_auc(pos_sims, neg_sims), 4),
            "mean_alias_cos": round(sum(pos_sims) / max(1, len(pos_sims)), 4),
            "mean_confusable_cos": round(sum(neg_sims) / max(1, len(neg_sims)), 4),
            "separation_gap": round((sum(pos_sims) / max(1, len(pos_sims))) - (sum(neg_sims) / max(1, len(neg_sims))), 4),
            "alias_recall_at_072": round(alias_recall_072, 4),
            "confusable_false_merge_at_072": round(confusable_false_merge_072, 4),
        },
        "isomorphic_retrieval": {
            "recall_at_1": round(iso_r1 / max(1, n_f), 4),
            "mrr": round(iso_mrr / max(1, n_f), 4),
            "surface_trap_win_rate": round(trap_wins / max(1, n_f), 4),
        },
        "mistake_crystal_retrieval": {
            "recall_at_1": round(crys_r1 / max(1, n_f), 4),
            "recall_at_3": round(crys_r3 / max(1, n_f), 4),
            "mrr": round(crys_mrr / max(1, n_f), 4),
        },
        "public_stem_triplet_win_rate": None if math.isnan(pub_win) else round(pub_win, 4),
    }


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--base-model", default="BAAI/bge-small-zh-v1.5")
    ap.add_argument("--out-dir", default="/kaggle/working/mangekyo-stem-embed-v1" if Path("/kaggle/working").exists() else "/tmp/mangekyo-stem-embed-v1")
    ap.add_argument("--epochs", type=int, default=3)
    ap.add_argument("--batch-size", type=int, default=32)
    ap.add_argument("--max-seq-length", type=int, default=128)
    ap.add_argument("--max-public-train", type=int, default=700)
    ap.add_argument("--curated-repeat", type=int, default=2)
    ap.add_argument("--lr", type=float, default=4e-5)
    ap.add_argument("--device", default="auto", choices=["auto", "cuda", "mps", "cpu"])
    ap.add_argument("--seed", type=int, default=42)
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()

    _ensure_deps(args.dry_run)
    rng = random.Random(args.seed)
    train_fams, test_fams = build_curated_splits(seed=args.seed)
    curated_train = family_to_triplets(train_fams, rng)
    print(f"[split] curated families: train={len(train_fams)} ({len(curated_train)} triplets), unseen_test={len(test_fams)}", flush=True)

    if args.dry_run:
        print("[dry-run] OK — zero family overlap verified.", flush=True)
        return

    import torch
    import torch.nn.functional as F
    from sentence_transformers import SentenceTransformer

    if args.device == "auto":
        device = "cuda" if torch.cuda.is_available() else ("mps" if torch.backends.mps.is_available() else "cpu")
    else:
        device = args.device
    torch.manual_seed(args.seed)
    print(f"[device] {device} | torch={torch.__version__} | cuda_count={torch.cuda.device_count()}", flush=True)

    public_train, public_test = load_public_stem_triplets(dry_run=False, seed=args.seed)
    rng.shuffle(public_train)
    pub_sub = public_train[: args.max_public_train]
    all_train = (curated_train * args.curated_repeat) + pub_sub
    rng.shuffle(all_train)
    print(f"[train] total training triplets={len(all_train)} (curatedx{args.curated_repeat}={len(curated_train)*args.curated_repeat}, public={len(pub_sub)}, public_test={len(public_test)})", flush=True)

    model = SentenceTransformer(args.base_model, device=device)
    model.max_seq_length = args.max_seq_length

    print("[eval] evaluating ZERO-SHOT base model on strictly unseen concepts & public test ...", flush=True)
    zero_shot_512 = evaluate_model(model, test_fams, public_test, truncate_dim=None)
    zero_shot_256 = evaluate_model(model, test_fams, public_test, truncate_dim=256)
    print("[eval] zero-shot 512d:", json.dumps(zero_shot_512, ensure_ascii=False), flush=True)

    out_path = Path(args.out_dir)
    out_path.mkdir(parents=True, exist_ok=True)

    # Native PyTorch Matryoshka InfoNCE + Mangekyo 0.72 Boundary-Calibration Loop
    # (fixed-length batching avoids dynamic MPS shader recompilation -> 10x faster on M4!)
    tokenizer = model.tokenizer
    backbone = model[0].auto_model
    backbone.to(device)
    backbone.train()

    def encode_cls(texts: list[str]) -> torch.Tensor:
        enc = tokenizer(
            texts,
            padding="max_length",
            truncation=True,
            max_length=args.max_seq_length,
            return_tensors="pt",
        )
        enc = {k: v.to(device) for k, v in enc.items()}
        out = backbone(**enc).last_hidden_state[:, 0]
        return out

    optimizer = torch.optim.AdamW(backbone.parameters(), lr=args.lr, weight_decay=0.01)
    total_steps = args.epochs * max(1, math.ceil(len(all_train) / args.batch_size))
    warmup_steps = max(1, int(0.1 * total_steps))

    def lr_lambda(step: int) -> float:
        if step < warmup_steps:
            return float(step + 1) / float(warmup_steps)
        prog = (step - warmup_steps) / max(1, total_steps - warmup_steps)
        return 0.5 * (1.0 + math.cos(math.pi * min(1.0, prog)))

    scheduler = torch.optim.lr_scheduler.LambdaLR(optimizer, lr_lambda)
    mrl_dims = [512, 256, 128]
    t0 = time.perf_counter()
    global_step = 0
    for ep in range(args.epochs):
        rng.shuffle(all_train)
        ep_loss = 0.0
        n_batches = 0
        for start in range(0, len(all_train), args.batch_size):
            batch = all_train[start : start + args.batch_size]
            if len(batch) < 2:
                continue
            bsz = len(batch)
            # Single concatenated forward pass (3*B) for maximum GPU/MPS utilization!
            all_texts = [t[0] for t in batch] + [t[1] for t in batch] + [t[2] for t in batch]
            optimizer.zero_grad(set_to_none=True)
            vecs = encode_cls(all_texts)
            a_raw, p_raw, n_raw = vecs[:bsz], vecs[bsz : 2 * bsz], vecs[2 * bsz :]

            loss = torch.tensor(0.0, device=device)
            labels = torch.arange(bsz, device=device)
            for dim in mrl_dims:
                a_n = F.normalize(a_raw[:, :dim], p=2, dim=-1)
                p_n = F.normalize(p_raw[:, :dim], p=2, dim=-1)
                n_n = F.normalize(n_raw[:, :dim], p=2, dim=-1)
                # InfoNCE over in-batch positives + explicit hard negatives
                cand = torch.cat([p_n, n_n], dim=0)
                logits = torch.matmul(a_n, cand.T) * 20.0
                nce = F.cross_entropy(logits, labels)
                # Direct Mangekyo entity-resolver 0.72 boundary calibration (pull alias >= 0.84, push confusable <= 0.48)
                cos_pos = (a_n * p_n).sum(dim=-1)
                cos_neg = (a_n * n_n).sum(dim=-1)
                margin_loss = (
                    0.8 * F.relu(0.84 - cos_pos).mean()
                    + 1.0 * F.relu(cos_neg - 0.48).mean()
                )
                loss = loss + (nce + margin_loss) / len(mrl_dims)

            loss.backward()
            torch.nn.utils.clip_grad_norm_(backbone.parameters(), 1.0)
            optimizer.step()
            scheduler.step()
            ep_loss += float(loss.detach().item())
            n_batches += 1
            global_step += 1
            if global_step % 20 == 0 or global_step == total_steps:
                print(f"[train] ep={ep+1}/{args.epochs} step={global_step}/{total_steps} loss={ep_loss/n_batches:.4f} elapsed={time.perf_counter()-t0:.1f}s", flush=True)

    backbone.eval()
    train_sec = round(time.perf_counter() - t0, 2)
    print(f"[train] finished in {train_sec}s", flush=True)

    print("[eval] evaluating FINE-TUNED mangekyo-stem-embed-v1 on strictly unseen concepts & public test ...", flush=True)
    ft_512 = evaluate_model(model, test_fams, public_test, truncate_dim=None)
    ft_256 = evaluate_model(model, test_fams, public_test, truncate_dim=256)
    print("[eval] fine-tuned 512d:", json.dumps(ft_512, ensure_ascii=False), flush=True)
    print("[eval] fine-tuned 256d:", json.dumps(ft_256, ensure_ascii=False), flush=True)

    # Save clean model + compact tar.gz + report
    model.save_pretrained(str(out_path))
    report = {
        "model_name": "mangekyo-stem-embed-v1",
        "base_model": args.base_model,
        "device": device,
        "train_seconds": train_sec,
        "train_triplets": len(all_train),
        "curated_train_families": len(train_fams),
        "curated_unseen_test_families": len(test_fams),
        "public_train_triplets": len(public_train),
        "public_test_triplets": len(public_test),
        "zero_shot_512d": zero_shot_512,
        "zero_shot_256d": zero_shot_256,
        "finetuned_512d": ft_512,
        "finetuned_256d": ft_256,
    }
    work_root = out_path.parent
    report_path = work_root / "eval_report.json"
    report_path.write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    (out_path / "eval_report.json").write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

    # Pack clean weights archive (excluding _checkpoints) for fast Kaggle download
    tar_path = work_root / "mangekyo-stem-embed-v1.tar.gz"
    with tarfile.open(tar_path, "w:gz") as tf:
        for child in sorted(out_path.rglob("*")):
            if "_checkpoints" in child.parts:
                continue
            tf.add(child, arcname=str(child.relative_to(work_root)))
    print(f"[done] saved model -> {out_path} & archive -> {tar_path} ({tar_path.stat().st_size / 1e6:.1f} MB)", flush=True)


if __name__ == "__main__":
    main()
