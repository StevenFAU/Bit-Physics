"""f64 reference for the shared 3D pressure solver: matrix-free UAAMG-preconditioned CG.

See ``docs/planning/rebuild-v2/poisson-solver-spike.md``. The WebGPU port is
``web/gpu/src/poisson.ts``.
"""

from .operator import AIR, FLUID, SOLID, Level, apply, assemble, coarsen, level_shapes
from .problems import Problem, make
from .solver import Hierarchy, build_hierarchy, iterations_to, pcg, vcycle

__all__ = [
    "AIR",
    "FLUID",
    "SOLID",
    "Hierarchy",
    "Level",
    "Problem",
    "apply",
    "assemble",
    "build_hierarchy",
    "coarsen",
    "iterations_to",
    "level_shapes",
    "make",
    "pcg",
    "vcycle",
]
