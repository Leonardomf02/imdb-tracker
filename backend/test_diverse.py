"""
Comprehensive multi-genre test for the recommendation engine.
Tests the algorithm across many different movie types to evaluate overall quality.
"""
import asyncio
import logging
from recommender import get_recommendations

logging.basicConfig(level=logging.WARNING, format='%(levelname)s: %(message)s')

# Each test case: (query, expected_genre_vibe, benchmark_movies)
# Benchmark movies are what ChatGPT/Claude would typically recommend
TEST_CASES = [
    {
        "query": "the girl next door",
        "genre": "Teen Comedy / Romance",
        "benchmark": {
            "American Pie", "Superbad", "She's All That", "10 Things I Hate About You",
            "Easy A", "Road Trip", "EuroTrip", "Project X", "Accepted", "17 Again",
            "Clueless", "Van Wilder", "Mean Girls", "She's the Man", "Old School",
            "Cruel Intentions", "Varsity Blues", "Adventureland",
        },
    },
    {
        "query": "john wick",
        "genre": "Action / Thriller",
        "benchmark": {
            "The Equalizer", "Atomic Blonde", "Nobody", "Taken", "The Raid: Redemption",
            "Kill Bill: Vol. 1", "Upgrade", "Crank", "Shoot 'Em Up",
            "The Man from Nowhere", "Extraction", "The Mechanic",
            "Collateral", "Leon: The Professional", "The Accountant",
        },
    },
    {
        "query": "the shawshank redemption",
        "genre": "Drama",
        "benchmark": {
            "The Green Mile", "The Godfather", "Schindler's List",
            "Forrest Gump", "One Flew Over the Cuckoo's Nest",
            "Good Will Hunting", "12 Angry Men", "The Pursuit of Happyness",
            "A Beautiful Mind", "Dead Poets Society", "The Pianist",
            "American History X", "Prisoners", "The Count of Monte Cristo",
        },
    },
    {
        "query": "the conjuring",
        "genre": "Horror",
        "benchmark": {
            "Insidious", "Annabelle", "The Nun", "Sinister", "The Exorcist",
            "Hereditary", "It", "A Quiet Place", "The Ring", "Paranormal Activity",
            "The Amityville Horror", "Poltergeist", "The Babadook", "Get Out",
        },
    },
    {
        "query": "interstellar",
        "genre": "Sci-Fi",
        "benchmark": {
            "Inception", "The Martian", "Gravity", "Arrival", "2001: A Space Odyssey",
            "Contact", "Ad Astra", "Moon", "Ex Machina", "Annihilation",
            "Blade Runner 2049", "The Prestige", "Tenet",
        },
    },
    {
        "query": "spirited away",
        "genre": "Animation",
        "benchmark": {
            "Howl's Moving Castle", "Princess Mononoke", "My Neighbor Totoro",
            "Kiki's Delivery Service", "Ponyo", "The Tale of The Princess Kaguya",
            "Castle in the Sky", "Nausicaä of the Valley of the Wind",
            "Paprika", "Akira", "Wolf Children", "Your Name.",
        },
    },
    {
        "query": "gone girl",
        "genre": "Thriller / Mystery",
        "benchmark": {
            "The Girl on the Train", "Sharp Objects", "Prisoners",
            "Zodiac", "Seven", "Shutter Island", "The Girl with the Dragon Tattoo",
            "Nocturnal Animals", "A Simple Favor", "Knives Out", "Side Effects",
            "The Invisible Man", "The Talented Mr. Ripley",
        },
    },
    {
        "query": "the grand budapest hotel",
        "genre": "Comedy / Art House",
        "benchmark": {
            "Moonrise Kingdom", "The Royal Tenenbaums", "Fantastic Mr. Fox",
            "The Life Aquatic with Steve Zissou", "The Darjeeling Limited",
            "Isle of Dogs", "Rushmore", "Jojo Rabbit", "The French Dispatch",
            "Amelie", "In Bruges",
        },
    },
    {
        "query": "pulp fiction",
        "genre": "Crime / Drama",
        "benchmark": {
            "Reservoir Dogs", "Kill Bill: Vol. 1", "Snatch", "Fight Club",
            "The Big Lebowski", "Trainspotting", "Lock, Stock and Two Smoking Barrels",
            "Goodfellas", "A Clockwork Orange", "Fargo",
            "No Country for Old Men", "True Romance", "Inglourious Basterds",
        },
    },
    {
        "query": "the notebook",
        "genre": "Romance / Drama",
        "benchmark": {
            "A Walk to Remember", "Dear John", "The Fault in Our Stars",
            "Me Before You", "P.S. I Love You", "The Best of Me",
            "The Longest Ride", "Safe Haven", "The Lucky One",
            "The Age of Adaline", "If I Stay", "The Vow", "About Time",
        },
    },
]


async def test_single(query: str, genre: str, benchmark: set, show_all: bool = True):
    """Test a single query and report results."""
    result = await get_recommendations(query=query, content_type="movie", limit=20)
    recs = result["recommendations"]
    titles = {r["title"] for r in recs}
    titles_lower = {t.lower() for t in titles}

    # Check benchmark overlap (case-insensitive)
    benchmark_lower = {b.lower() for b in benchmark}
    hits_lower = titles_lower & benchmark_lower
    hit_count = len(hits_lower)
    bench_pct = hit_count * 100 // len(benchmark) if benchmark else 0

    # Check genre relevance (how many recs share genres with seed)
    based_on = result.get("based_on", [])
    seed_genres = set()
    for b in based_on:
        seed_genres.update(b.get("genres", []))

    genre_relevant = 0
    for r in recs:
        if set(r.get("genres", [])) & seed_genres:
            genre_relevant += 1
    genre_pct = genre_relevant * 100 // len(recs) if recs else 0

    # Rating quality
    ratings = [r["rating"] for r in recs if r.get("rating")]
    avg_rating = sum(ratings) / len(ratings) if ratings else 0

    print(f"\n{'='*70}")
    print(f"Query: \"{query}\" [{genre}]")
    print(f"Based on: {', '.join(b['title'] for b in based_on[:3])}")
    print(f"Benchmark: {hit_count}/{len(benchmark)} ({bench_pct}%)")
    print(f"Genre relevance: {genre_relevant}/{len(recs)} ({genre_pct}%)")
    print(f"Avg rating: {avg_rating:.1f}")
    print(f"{'-'*70}")

    if show_all:
        for i, r in enumerate(recs, 1):
            title = r["title"]
            genres = ", ".join(r.get("genres", [])[:3])
            rating = r.get("rating", "?")
            votes = r.get("vote_count", 0)
            score = r.get("match_score", 0)
            mark = " ★" if title.lower() in benchmark_lower else ""
            print(f"  {i:2d}. {title} ({r.get('year', '?')}) [{genres}] "
                  f"R:{rating} V:{votes:,} S:{score}%{mark}")

    missed = {b for b in benchmark if b.lower() not in titles_lower}
    if missed and show_all:
        print(f"\n  Missing benchmark: {', '.join(sorted(missed)[:10])}")

    return {
        "query": query,
        "genre": genre,
        "bench_hits": hit_count,
        "bench_total": len(benchmark),
        "bench_pct": bench_pct,
        "genre_pct": genre_pct,
        "avg_rating": avg_rating,
        "count": len(recs),
    }


async def run_all():
    """Run all test cases sequentially."""
    results = []
    for tc in TEST_CASES:
        r = await test_single(tc["query"], tc["genre"], tc["benchmark"])
        results.append(r)

    # Summary
    print(f"\n{'='*70}")
    print("SUMMARY")
    print(f"{'='*70}")
    total_hits = 0
    total_bench = 0
    for r in results:
        total_hits += r["bench_hits"]
        total_bench += r["bench_total"]
        print(f"  {r['query']:35s} [{r['genre']:20s}] "
              f"Bench: {r['bench_hits']:2d}/{r['bench_total']:2d} ({r['bench_pct']:3d}%) "
              f"Genre: {r['genre_pct']:3d}% "
              f"Rating: {r['avg_rating']:.1f} "
              f"Count: {r['count']}")
    
    avg_bench = total_hits * 100 // total_bench if total_bench else 0
    avg_genre = sum(r["genre_pct"] for r in results) // len(results) if results else 0
    avg_rating = sum(r["avg_rating"] for r in results) / len(results) if results else 0
    print(f"\n  {'AVERAGE':35s} {'':22s} "
          f"Bench: {total_hits:2d}/{total_bench:3d} ({avg_bench:3d}%) "
          f"Genre: {avg_genre:3d}% "
          f"Rating: {avg_rating:.1f}")


async def test_one(query: str):
    """Quick test for a single query."""
    for tc in TEST_CASES:
        if tc["query"] == query:
            await test_single(query, tc["genre"], tc["benchmark"])
            return
    # No benchmark available, still test
    await test_single(query, "Unknown", set())


if __name__ == "__main__":
    import sys
    if len(sys.argv) > 1:
        q = " ".join(sys.argv[1:])
        asyncio.run(test_one(q))
    else:
        asyncio.run(run_all())
