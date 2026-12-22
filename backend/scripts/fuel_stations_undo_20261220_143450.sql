-- Undo for scripts/fuel_stations_cleanup.py --apply
UPDATE fuel_logs SET fuel_station = 'Trip Sheet' WHERE id IN (64, 65, 66, 67, 68, 69, 70, 78, 299, 468, 1650);
UPDATE fuel_logs SET fuel_station = 'HP' WHERE id IN (257, 360, 480, 524, 654, 851, 852, 897, 934, 935, 998, 1010, 1024, 1044, 1122, 1125, 1146, 1268, 1271, 1390, 1505, 1600);
UPDATE fuel_logs SET fuel_station = 'RAMRSH FUELS' WHERE id IN (871);
UPDATE fuel_logs SET fuel_station = 'GILBARCO' WHERE id IN (1255, 1555);
DELETE FROM cfs_yard_edit_events WHERE entry_id IN (33, 34, 35, 36, 37, 38) AND actor_name = 'Fuel station clean-up';
DELETE FROM cfs_yard_entries WHERE id IN (33, 34, 35, 36, 37, 38);
DELETE FROM fuel_log_edit_events WHERE actor_name = 'Fuel station clean-up';
