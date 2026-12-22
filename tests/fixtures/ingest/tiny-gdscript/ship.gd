class_name Ship extends Node2D

signal landed(speed: float)
enum Phase { FLYING, LANDED }
enum { LEFT, RIGHT }
const LIMIT := 4.5
const Other = preload("res://other.gd")
var speed := 0.0

func _init(): speed = 1.0

static func of(text: String, limit := 3) -> Ship:
	const LOCAL = 1
	var pick = func(row): return row
	return pick.call(text)

class Leg extends RefCounted:
	const LENGTH = 2
	func _init(): pass
	func fold(): helper(); if LENGTH: return

func helper() -> void: pass

func test_it_lands() -> void: helper()
