-- Run after gallery-groups.sql and gallery-likes.sql.
-- Seeds 12–28 likes for each existing gallery group that currently has fewer than 10.
begin;

-- Keep concurrent seed runs from both observing the same below-threshold counts.
select pg_advisory_xact_lock(hashtextextended('public.seed-gallery-likes', 0));

with existing_groups as (
  select lower(btrim(photos.group_title)) as group_title
  from public.photos as photos
  where photos.group_title is not null
    and char_length(btrim(photos.group_title)) between 1 and 255

  union

  select lower(btrim(videos.group_title)) as group_title
  from public.videos as videos
  where videos.group_title is not null
    and char_length(btrim(videos.group_title)) between 1 and 255
), groups_to_seed as (
  select groups.group_title
  from existing_groups as groups
  left join public.gallery_group_likes as likes
    on likes.group_title = groups.group_title
  group by groups.group_title
  having count(likes.id) < 10
), seed_counts as (
  select
    groups.group_title,
    (12 + floor(random() * 17))::integer as like_count
  from groups_to_seed as groups
)
insert into public.gallery_group_likes (group_title, device_id)
select
  seeds.group_title,
  gen_random_uuid()
from seed_counts as seeds
cross join lateral generate_series(1, seeds.like_count) as generated_like(seed_number)
on conflict on constraint gallery_group_likes_group_device_unique do nothing;

commit;
