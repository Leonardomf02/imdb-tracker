"""Test v7 algorithm quality against ChatGPT/Claude benchmarks."""
import asyncio
import httpx
import logging
from recommender import (
    get_recommendations, _imdb_more_like_this, _score_first_degree,
    _pick_expansion_seeds, _expand_seeds, _apply_expansion,
    _genre_overlap_score,
)

logging.basicConfig(level=logging.INFO, format='%(levelname)s: %(message)s')

# ChatGPT + Claude benchmark movies for "The Girl Next Door"
BENCHMARK = {
    "American Pie", "Superbad", "Can't Hardly Wait", "She's All That",
    "10 Things I Hate About You", "Easy A", "Road Trip", "The Hot Chick",
    "Varsity Blues", "Cruel Intentions", "EuroTrip", "Project X",
    "Accepted", "17 Again", "Clueless", "Van Wilder", "Risky Business",
    "Ferris Bueller's Day Off", "Old School", "Blockers", "Adventureland",
    "Mean Girls", "She's the Man", "Just One of the Guys", "The First Time",
    "Nick and Norah's Infinite Playlist", "Do Revenge",
    "To All the Boys I've Loved Before", "The Kissing Booth", "The DUFF",
    "Porky's", "Grease", "Say Anything...", "Never Been Kissed",
}


async def debug_expansion():
    """Show what expansion seeds are picked and what they find."""
    async with httpx.AsyncClient(timeout=20.0) as client:
        seed, recs = await _imdb_more_like_this('tt0265208', client, count=50)
        print(f"Seed: {seed['title']} genres={seed.get('genres', [])}")
        print(f"1st degree: {len(recs)} results")

        seed_genres = seed.get("genres", [])
        score_map = {}
        rec_map = {}
        first_degree = list(_score_first_degree(recs, score_map, rec_map, seed_genres=seed_genres))

        print("\nTop 20 1st-degree:")
        sorted_first = sorted(score_map.items(), key=lambda x: -x[1])
        for i, (iid, score) in enumerate(sorted_first[:20]):
            r = rec_map[iid]
            title = r["title"]
            mark = " ★" if title in BENCHMARK else ""
            print(f"  {i+1:2d}. {title} ({r.get('year', '?')}) score={score:.2f}{mark}")

        seed_genres = seed.get("genres", [])
        seeds_picked = _pick_expansion_seeds(
            first_degree, seed_genres, {seed["imdb_id"]}, count=20,
            seed_titles=[seed["title"]],
        )
        print(f"\nSeed genres: {seed_genres}")
        print(f"Expansion seeds ({len(seeds_picked)}):")
        for s in seeds_picked:
            print(f"  - {s['title']} ({s.get('year', '?')}) genres={s.get('genres', [])}")


async def test_full():
    """Full test: get recommendations and compare against benchmark."""
    result = await get_recommendations(query="the girl next door", content_type="movie", limit=20)
    titles = {r["title"] for r in result["recommendations"]}

    print(f"\n{'='*60}")
    print(f"Based on: {[b['title'] for b in result.get('based_on', [])]}")
    print(f"Sources: {result.get('sources', [])}")
    print(f"{len(result['recommendations'])} recommendations:")
    
    hits = 0
    for i, r in enumerate(result["recommendations"], 1):
        title = r["title"]
        genres = ", ".join(r.get("genres", [])[:3])
        mark = " ★ BENCHMARK" if title in BENCHMARK else ""
        if mark:
            hits += 1
        print(f"  {i:2d}. {title} ({r.get('year', '?')}) [{genres}] - {r.get('match_score', 0)}%{mark}")
    
    print(f"\nBenchmark overlap: {hits}/{len(BENCHMARK)} ({hits*100//len(BENCHMARK)}%)")
    print(f"Missing from benchmark: {BENCHMARK - titles}")


async def debug_scores():
    """Show expansion-only results and score ranges."""
    async with httpx.AsyncClient(timeout=20.0) as client:
        seed, recs = await _imdb_more_like_this("tt0265208", client, count=50)
        score_map = {}
        rec_map = {}
        seed_genres = seed.get("genres", [])
        first_degree = list(_score_first_degree(recs, score_map, rec_map, seed_genres=seed_genres))
        expansion = await _expand_seeds(
            first_degree, seed_genres, {seed["imdb_id"]}, client, top_n=8, count=25
        )

        exp_before = set(score_map.keys())
        _apply_expansion(expansion, score_map, rec_map, seed_genres=seed_genres)

        # Expansion-only results
        exp_only = [
            (score_map[iid], rec_map[iid])
            for iid in score_map
            if iid not in exp_before
        ]
        exp_only.sort(key=lambda x: -x[0])

        print(f"Expansion-only results: {len(exp_only)}")
        print("Top 30 expansion-only:")
        for i, (score, m) in enumerate(exp_only[:30]):
            mark = " ***" if m["title"] in BENCHMARK else ""
            print(f"  {i+1:2d}. {m['title']} ({m.get('year', '?')}) score={score:.2f}{mark}")

        first_scores = sorted(
            [(score_map[iid], rec_map[iid]["title"]) for iid in exp_before],
            key=lambda x: -x[0],
        )
        print(f"\n1st-degree score range (after expansion boost):")
        print(f"  Top 5: {[(f'{s:.2f} {t}') for s, t in first_scores[:5]]}")
        print(f"  Bottom 5: {[(f'{s:.2f} {t}') for s, t in first_scores[-5:]]}")


async def test_generate_more():
    """Test that 'generate more' returns new results across 3 batches."""
    all_ids = []
    all_titles = set()
    
    for batch_num in range(1, 4):
        print(f"\n=== Batch {batch_num} ===")
        result = await get_recommendations(
            query="the girl next door", content_type="movie", limit=20,
            exclude_ids=all_ids,
        )
        batch_titles = [r["title"] for r in result["recommendations"]]
        batch_ids = [r["imdb_id"] for r in result["recommendations"]]
        
        print(f"Batch {batch_num}: {len(result['recommendations'])} results")
        for i, t in enumerate(batch_titles, 1):
            mark = " ★" if t in BENCHMARK else ""
            print(f"  {i:2d}. {t}{mark}")
        
        overlap = set(batch_titles) & all_titles
        if overlap:
            print(f"  OVERLAP with previous: {overlap}")
        
        all_ids.extend(batch_ids)
        all_titles.update(batch_titles)
    
    all_hits = all_titles & BENCHMARK
    print(f"\nTotal across 3 batches: {len(all_titles)} unique movies")
    print(f"Benchmark hits: {len(all_hits)}/{len(BENCHMARK)}")
    print(f"Matched: {all_hits}")
    print(f"Missing: {BENCHMARK - all_titles}")


if __name__ == "__main__":
    import sys
    if len(sys.argv) > 1 and sys.argv[1] == "expand":
        asyncio.run(debug_expansion())
    elif len(sys.argv) > 1 and sys.argv[1] == "more":
        asyncio.run(test_generate_more())
    elif len(sys.argv) > 1 and sys.argv[1] == "scores":
        asyncio.run(debug_scores())
    else:
        asyncio.run(debug_expansion())
        asyncio.run(test_full())
