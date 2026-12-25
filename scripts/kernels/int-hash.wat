;; The last steps of MurmurHash3 on a number of 64 bits.
(func $hash_64 (inline) (param $value i64) (result i64)
	(local.set $value (i64.mul
		(i64.xor (local.get $value) (i64.shr_u (local.get $value) (i64.const 33)))
		(i64.const 0xff51afd7ed558ccd)))
	(local.set $value (i64.mul
		(i64.xor (local.get $value) (i64.shr_u (local.get $value) (i64.const 33)))
		(i64.const 0xc4ceb9fe1a85ec53)))
	(i64.xor (local.get $value) (i64.shr_u (local.get $value) (i64.const 33))))

;; Puts the hashes of $count numbers of 64 bits into the places of the numbers. The salt comes in two halves.
(func $int_hash_64 (export "int_hash_64") (param $from i32) (param $count i32) (param $low i32) (param $high i32)
	(local $last i32) (local $salt i64)
	(local.set $salt (i64.or
		(i64.extend_i32_u (local.get $low))
		(i64.shl (i64.extend_i32_u (local.get $high)) (i64.const 32))))
	(local.set $last (i32.add (local.get $from) (i32.shl (local.get $count) (i32.const 3))))
	(block $done
		(loop $next
			(br_if $done (i32.ge_u (local.get $from) (local.get $last)))
			(i64.store (local.get $from) (call $hash_64 (i64.xor (i64.load (local.get $from)) (local.get $salt))))
			(local.set $from (i32.add (local.get $from) (i32.const 8)))
			(br $next))))

;; Writes hashes of 32 bits of $count numbers of 64 bits to $at, which may be the place of the first number.
(func $int_hash_32 (export "int_hash_32") (param $from i32) (param $count i32) (param $low i32) (param $high i32) (param $at i32)
	(local $last i32) (local $salt i64) (local $key i64)
	(local.set $salt (i64.or
		(i64.extend_i32_u (local.get $low))
		(i64.shl (i64.extend_i32_u (local.get $high)) (i64.const 32))))
	(local.set $last (i32.add (local.get $from) (i32.shl (local.get $count) (i32.const 3))))
	(block $done
		(loop $next
			(br_if $done (i32.ge_u (local.get $from) (local.get $last)))
			(local.set $key (i64.xor (i64.load (local.get $from)) (local.get $salt)))
			(local.set $key (i64.add
				(i64.xor (local.get $key) (i64.const -1))
				(i64.shl (local.get $key) (i64.const 18))))
			(local.set $key (i64.xor (local.get $key) (i64.rotr (local.get $key) (i64.const 31))))
			(local.set $key (i64.mul (local.get $key) (i64.const 21)))
			(local.set $key (i64.xor (local.get $key) (i64.rotr (local.get $key) (i64.const 11))))
			(local.set $key (i64.add (local.get $key) (i64.shl (local.get $key) (i64.const 6))))
			(local.set $key (i64.xor (local.get $key) (i64.rotr (local.get $key) (i64.const 22))))
			(i32.store (local.get $at) (i32.wrap_i64 (local.get $key)))
			(local.set $at (i32.add (local.get $at) (i32.const 4)))
			(local.set $from (i32.add (local.get $from) (i32.const 8)))
			(br $next))))
