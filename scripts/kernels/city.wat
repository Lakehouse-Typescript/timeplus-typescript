;; Mixes the bytes in [$p, $end), which are whole blocks of 64, into the state of CityHash at $state: x, y, z and two pairs v and w.
(func $city_mix (export "city_mix") (param $state i32) (param $p i32) (param $end i32)
	(local $x i64) (local $y i64) (local $z i64) (local $v1 i64) (local $v2 i64) (local $w1 i64) (local $w2 i64)
	(local $a i64) (local $b i64) (local $c i64)
	(local.set $x (i64.load (local.get $state)))
	(local.set $y (i64.load offset=8 (local.get $state)))
	(local.set $z (i64.load offset=16 (local.get $state)))
	(local.set $v1 (i64.load offset=24 (local.get $state)))
	(local.set $v2 (i64.load offset=32 (local.get $state)))
	(local.set $w1 (i64.load offset=40 (local.get $state)))
	(local.set $w2 (i64.load offset=48 (local.get $state)))
	(block $done
		(loop $next
			(br_if $done (i32.ge_u (local.get $p) (local.get $end)))
			;; x = rotr(x + y + v1 + data[2], 37) * k1 ^ w2
			(local.set $x (i64.xor (local.get $w2) (i64.mul (i64.const 0xb492b66fbe98f273) (i64.rotr
				(i64.add (i64.add (local.get $x) (local.get $y)) (i64.add (local.get $v1) (i64.load offset=16 (local.get $p))))
				(i64.const 37)))))
			;; y = rotr(y + v2 + data[6], 42) * k1 ^ v1
			(local.set $y (i64.xor (local.get $v1) (i64.mul (i64.const 0xb492b66fbe98f273) (i64.rotr
				(i64.add (i64.add (local.get $y) (local.get $v2)) (i64.load offset=48 (local.get $p)))
				(i64.const 42)))))
			(local.set $z (i64.rotr (i64.xor (local.get $z) (local.get $w1)) (i64.const 33)))

			;; v from the first half of the block, with the seeds v2 * k1 and x + w1
			(local.set $a (i64.add (i64.mul (local.get $v2) (i64.const 0xb492b66fbe98f273)) (i64.load (local.get $p))))
			(local.set $b (i64.rotr
				(i64.add (i64.add (local.get $x) (local.get $w1)) (i64.add (local.get $a) (i64.load offset=24 (local.get $p))))
				(i64.const 21)))
			(local.set $c (i64.add (local.get $a) (i64.add (i64.load offset=8 (local.get $p)) (i64.load offset=16 (local.get $p)))))
			(local.set $v1 (i64.add (local.get $c) (i64.load offset=24 (local.get $p))))
			(local.set $v2 (i64.add (local.get $a) (i64.add (local.get $b) (i64.rotr (local.get $c) (i64.const 44)))))

			;; w from the second half, with the seeds z + w2 and y
			(local.set $a (i64.add (i64.add (local.get $z) (local.get $w2)) (i64.load offset=32 (local.get $p))))
			(local.set $b (i64.rotr
				(i64.add (local.get $y) (i64.add (local.get $a) (i64.load offset=56 (local.get $p))))
				(i64.const 21)))
			(local.set $c (i64.add (local.get $a) (i64.add (i64.load offset=40 (local.get $p)) (i64.load offset=48 (local.get $p)))))
			(local.set $w1 (i64.add (local.get $c) (i64.load offset=56 (local.get $p))))
			(local.set $w2 (i64.add (local.get $a) (i64.add (local.get $b) (i64.rotr (local.get $c) (i64.const 44)))))

			(local.set $a (local.get $z))
			(local.set $z (local.get $x))
			(local.set $x (local.get $a))
			(local.set $p (i32.add (local.get $p) (i32.const 64)))
			(br $next)))
	(i64.store (local.get $state) (local.get $x))
	(i64.store offset=8 (local.get $state) (local.get $y))
	(i64.store offset=16 (local.get $state) (local.get $z))
	(i64.store offset=24 (local.get $state) (local.get $v1))
	(i64.store offset=32 (local.get $state) (local.get $v2))
	(i64.store offset=40 (local.get $state) (local.get $w1))
	(i64.store offset=48 (local.get $state) (local.get $w2)))
